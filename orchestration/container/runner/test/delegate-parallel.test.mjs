import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import './helpers/test-env.mjs';

const sse = events => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
const statusEvents = report => [
  { type: 'tool_start', toolName: 'delegate_status' },
  { type: 'tool_end', toolName: 'delegate_status', isError: false, details: { delegateStatus: report } },
];

test('delegate_parallel fans out concurrently, aggregates results, and validates tasks', async () => {
  const { makeDelegateParallelTool, makeDelegateAgentTool, beginDelegationTurn } =
    await import('../dist/tools/delegate.js');
  const { setOrchestratorUrl, AGENT_ID } = await import('../dist/config.js');
  const { startPromptExecution } = await import('../dist/services/prompt-execution.service.js');
  const execution = await startPromptExecution('parent-session', { runId: 'parallel-parent' });

  const requests = [];
  let active = 0;
  let maxActive = 0;
  let expectedConcurrent = 1;
  const held = [];
  const releaseHeld = () => held.splice(0).forEach(release => release());

  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    requests.push({ ...data, capability: req.headers['x-delegation-capability'] });

    if (data.toAgentId === 'gamma') {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'limit reached', code: 'DELEGATION_LIMIT' }));
      return;
    }

    active += 1;
    maxActive = Math.max(maxActive, active);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(sse([{ type: 'delegation_start' }]));
    // Hold every stream until the expected number of calls overlap; a sequential
    // implementation would only ever reach one and fall through on the timeout.
    await new Promise(resolve => {
      held.push(resolve);
      if (held.length >= expectedConcurrent) releaseHeld();
      setTimeout(resolve, 1500);
    });
    const report = data.toAgentId === 'beta'
      ? { status: 'needs_confirmation', summary: 'beta drafted a plan', remaining: 'beta needs approval' }
      : { status: 'success', summary: `${data.toAgentId} done` };
    res.end(sse([
      { type: 'text_delta', delta: `result from ${data.toAgentId}` },
      ...statusEvents(report),
      { type: 'done' },
      { type: 'delegation_end' },
    ]));
    active -= 1;
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  setOrchestratorUrl(`http://127.0.0.1:${server.address().port}`);

  const sessionId = 'parent-session';
  const capability = () => 'cap-token';
  const tool = makeDelegateParallelTool(sessionId, capability, 2);
  const run = (params, updates = []) =>
    tool.execute('call-1', params, undefined, update => updates.push(update.content[0].text));

  try {
    expectedConcurrent = 2;
    const updates = [];
    const result = await run({
      tasks: [
        { toAgentId: 'alpha', prompt: 'task A' },
        { toAgentId: 'beta', prompt: 'task B' },
      ],
    }, updates);
    const text = result.content[0].text;

    assert.equal(maxActive, 2);
    assert.deepEqual(requests.map(r => r.toAgentId).sort(), ['alpha', 'beta']);
    for (const request of requests) {
      assert.equal(request.capability, 'cap-token');
      assert.equal(request.fromAgentId, AGENT_ID);
      assert.equal(request.fromSessionId, sessionId);
      assert.match(request.prompt, /\[Delegation handoff protocol\]/);
    }
    assert.match(text, /## alpha — completed\nresult from alpha/);
    // The success summary is kept even when the delegated run also streamed text.
    assert.match(text, /result from alpha\n\n\[alpha reported success\] alpha done/);
    assert.match(text, /## beta — needs confirmation\nresult from beta/);
    assert.match(text, /\[Delegation status: confirmation required\]\n- beta: .*beta needs approval/);
    assert.equal(result.details.isError, false);
    assert.equal(result.details.requiresMainDecision, true);
    assert.deepEqual(result.details.parallel.map(p => [p.toAgentId, p.status]), [
      ['alpha', 'success'],
      ['beta', 'needs_confirmation'],
    ]);
    assert.ok(updates.some(update => update.includes('[alpha]') && update.includes('[beta]')));

    // A pending confirmation blocks every delegation tool until the next user turn.
    const blocked = await makeDelegateAgentTool(sessionId, capability)
      .execute('call-2', { toAgentId: 'alpha', prompt: 'again' });
    assert.equal(blocked.details.isError, true);
    assert.ok(blocked.details.blockedByDelegateStatus);
    beginDelegationTurn(sessionId);

    requests.length = 0;
    expectedConcurrent = 1;
    const partial = await run({
      tasks: [
        { toAgentId: 'alpha', prompt: 'task A' },
        { toAgentId: 'gamma', prompt: 'task C' },
      ],
    });
    assert.match(partial.content[0].text, /## gamma — failed\nDelegation failed: HTTP 429/);
    assert.equal(partial.details.isError, false);
    assert.equal(partial.details.requiresMainDecision, true);
    beginDelegationTurn(sessionId);

    requests.length = 0;
    const invalid = [
      { tasks: [{ toAgentId: 'alpha', prompt: 'a' }, { toAgentId: 'ALPHA', prompt: 'b' }] },
      { tasks: [{ toAgentId: 'alpha', prompt: 'a' }] },
      {
        tasks: [
          { toAgentId: 'alpha', prompt: 'a' },
          { toAgentId: 'beta', prompt: 'b' },
          { toAgentId: 'delta', prompt: 'c' },
        ],
      },
    ];
    for (const params of invalid) {
      const rejected = await run(params);
      assert.equal(rejected.details.isError, true, JSON.stringify(params));
    }
    const noCapability = await makeDelegateParallelTool(sessionId, () => undefined, 2).execute('call-3', {
      tasks: [{ toAgentId: 'alpha', prompt: 'a' }, { toAgentId: 'beta', prompt: 'b' }],
    });
    assert.match(noCapability.content[0].text, /Delegation is unavailable/);
    assert.equal(requests.length, 0);
    const self = await makeDelegateAgentTool(sessionId, capability).execute('self-child', { toAgentId: AGENT_ID, prompt: 'independent child session' });
    assert.equal(self.details.requiresMainDecision, false);
    assert.equal(requests[0].toAgentId, AGENT_ID);
  } finally {
    await execution.finish();
    setOrchestratorUrl('http://127.0.0.1:1');
    releaseHeld();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('delegate_agent progress keeps tool steps visible when the child streams blank text', async () => {
  const { makeDelegateAgentTool } = await import('../dist/tools/delegate.js');
  const { setOrchestratorUrl } = await import('../dist/config.js');
  const { startPromptExecution } = await import('../dist/services/prompt-execution.service.js');
  const sessionId = 'progress-session';
  const execution = await startPromptExecution(sessionId, { runId: 'progress-parent' });
  const server = createServer(async (req, res) => {
    for await (const _ of req);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(sse([
      { type: 'delegation_start' },
      { type: 'model_retry', attempt: 1, maxAttempts: 3, message: 'Model server overloaded' },
      // Older Runners emitted agent_error before pi retried; it is not terminal.
      { type: 'agent_error', message: 'Context size has been exceeded.' },
      { type: 'text_delta', delta: '\n\n' },
      { type: 'tool_start', toolName: 'bash', toolCallId: 't1', args: { command: 'ls -la' } },
      { type: 'tool_end', toolName: 'bash', toolCallId: 't1', isError: false },
      { type: 'text_delta', delta: '\n\n\n\n' },
      { type: 'text_delta', delta: 'workspace is empty' },
      { type: 'tool_start', toolName: 'delegate_status', toolCallId: 't2', args: { status: 'success', summary: 'listed files' } },
      { type: 'tool_end', toolName: 'delegate_status', toolCallId: 't2', isError: false, details: { delegateStatus: { status: 'success', summary: 'listed files' } } },
      { type: 'done' },
      { type: 'delegation_end' },
    ]));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  setOrchestratorUrl(`http://127.0.0.1:${server.address().port}`);
  const updates = [];
  try {
    const outcome = await makeDelegateAgentTool(sessionId, () => 'cap-token')
      .execute('call-p', { toAgentId: 'alpha', prompt: 'list' }, undefined, update => updates.push(update.content[0].text));
    assert.doesNotMatch(outcome.content[0].text, /Delegation failed|Context size/);
    assert.ok(updates.length > 0);
    assert.ok(updates.every(update => update.trim().length > 0), JSON.stringify(updates));
    const last = updates.at(-1);
    assert.match(last, /⏳ 模型重試 1\/3：Model server overloaded/);
    assert.match(last, /✓ bash: ls -la/);
    assert.doesNotMatch(last, /🔧 bash/);
    assert.match(last, /✓ delegate_status: listed files/);
    assert.match(last, /workspace is empty$/);
  } finally {
    await execution.finish();
    setOrchestratorUrl('http://127.0.0.1:1');
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('delegate_agent tells the caller which changed files were not delivered', async () => {
  const { makeDelegateAgentTool } = await import('../dist/tools/delegate.js');
  const { setOrchestratorUrl } = await import('../dist/config.js');
  const { startPromptExecution } = await import('../dist/services/prompt-execution.service.js');
  const sessionId = 'undelivered-session';
  const execution = await startPromptExecution(sessionId, { runId: 'undelivered-parent' });
  const server = createServer(async (req, res) => {
    for await (const _ of req);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(sse([
      { type: 'delegation_start' },
      { type: 'text_delta', delta: 'wrote the report' },
      { type: 'tool_end', toolName: 'delegate_status', toolCallId: 't1', isError: false, details: { delegateStatus: { status: 'success', summary: 'done' } } },
      { type: 'done' },
      { type: 'delegation_end', undeliveredFiles: ['out/report.md', 42] },
    ]));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  setOrchestratorUrl(`http://127.0.0.1:${server.address().port}`);
  try {
    const result = await makeDelegateAgentTool(sessionId, () => 'cap-token').execute('call-u', { toAgentId: 'alpha', prompt: 'write' });
    const text = result.content.map(part => part.text).join('');
    assert.match(text, /\[Not delivered\][^\n]*out\/report\.md/);
    assert.doesNotMatch(text, /42/);
  } finally {
    await execution.finish();
    setOrchestratorUrl('http://127.0.0.1:1');
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});
