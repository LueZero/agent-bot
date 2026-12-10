import assert from 'node:assert/strict';
import test from 'node:test';
import { startA2aTestServer } from './helpers/a2a-test-server.mjs';

const DELEGATION_EXTENSION = 'urn:iotbot:delegation:v1';
const statusEvents = report => [
  { type: 'tool_start', toolName: 'delegate_status' },
  { type: 'tool_end', toolName: 'delegate_status', isError: false, details: { delegateStatus: report } },
];

test('delegate_parallel fans out concurrently, aggregates results, and validates tasks', async t => {
  const { makeDelegateParallelTool, makeDelegateAgentTool, beginDelegationTurn } =
    await import('../dist/tools/delegate.js');
  const { AGENT_ID } = await import('../dist/config.js');
  const { startPromptExecution } = await import('../dist/services/prompt-execution.service.js');

  let active = 0;
  let maxActive = 0;
  let expectedConcurrent = 1;
  const held = [];
  const cardFor = name => ({ title: `${name} report`, lines: ['  Original report  '],
    review: { fields: [{ label: 'Source', value: ` ${name}.csv ` }] } });
  const releaseHeld = () => held.splice(0).forEach(release => release());
  const { requests } = await startA2aTestServer(t, async ({ envelope, publish, complete, fail }) => {
    if (envelope.toAgentId === 'gamma') {
      publish([{ type: 'delegation_error', code: 'DELEGATION_LIMIT', message: 'limit reached', notDispatched: true }]);
      complete();
      return;
    }
    if (envelope.toAgentId === 'uncertain') {
      fail('REMOTE_ERROR: contact lost after dispatch');
      return;
    }

    active += 1;
    maxActive = Math.max(maxActive, active);
    publish([{ type: 'delegation_start' }]);
    // Hold every stream until the expected number of calls overlap; a sequential
    // implementation would only ever reach one and fall through on the timeout.
    await new Promise(resolve => {
      held.push(resolve);
      if (held.length >= expectedConcurrent) releaseHeld();
      setTimeout(resolve, 1500);
    });
    const report = envelope.toAgentId === 'beta'
      ? { status: 'needs_confirmation', summary: 'beta drafted a plan', remaining: 'beta needs approval' }
      : { status: 'success', summary: `${envelope.toAgentId} done` };
    publish([
      { type: 'text_delta', delta: `result from ${envelope.toAgentId}` },
      { type: 'tool_end', toolName: 'report', presentations: [{
        ...cardFor(envelope.toAgentId), review: { ...cardFor(envelope.toAgentId).review, prompt: 'unrecognized metadata' },
      }] },
      { type: 'tool_end', toolName: 'report', isError: true, presentations: [cardFor('failed tool')] },
      ...statusEvents(report),
      { type: 'done' },
      { type: 'delegation_end' },
    ]);
    complete('');
    active -= 1;
  });
  const execution = await startPromptExecution('parent-session', { runId: 'parallel-parent' });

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
    assert.deepEqual(requests.map(r => r.message.metadata[DELEGATION_EXTENSION].toAgentId).sort(), ['alpha', 'beta']);
    for (const request of requests) {
      const envelope = request.message.metadata[DELEGATION_EXTENSION];
      assert.equal(request.capability, 'cap-token');
      assert.equal(envelope.fromAgentId, AGENT_ID);
      assert.equal(envelope.fromSessionId, sessionId);
      assert.match(envelope.prompt, /^task [AB]$/);
    }
    assert.match(text, /## alpha — completed\nresult from alpha/);
    // The success summary is kept even when the delegated run also streamed text.
    assert.match(text, /result from alpha\n\n\[alpha reported success\] alpha done/);
    assert.match(text, /## beta — needs confirmation\nresult from beta/);
    assert.match(text, /\[Delegation status: confirmation required\]\n- beta: .*beta needs approval/);
    assert.equal(result.details.isError, false);
    assert.equal(result.details.requiresMainDecision, true);
    assert.deepEqual(result.details.presentations.toSorted((a, b) => a.title.localeCompare(b.title)), [cardFor('alpha'), cardFor('beta')]);
    assert.deepEqual(result.details.parallel.map(p => [p.toAgentId, p.status]), [
      ['alpha', 'success'],
      ['beta', 'needs_confirmation'],
    ]);
    assert.ok(updates.some(update => update.includes('[alpha]') && update.includes('[beta]')));

    const singleTool = makeDelegateAgentTool(sessionId, capability);
    const blocked = await singleTool.execute('call-2', { toAgentId: 'beta', prompt: 'again' });
    assert.equal(blocked.details.isError, true);
    assert.deepEqual(blocked.details.blockedTargets, ['beta']);
    assert.match(blocked.content[0].text, /beta needs approval/);
    const blockedBatch = await run({ tasks: [{ toAgentId: 'alpha', prompt: 'A' }, { toAgentId: 'beta', prompt: 'B' }] });
    assert.deepEqual(blockedBatch.details.blockedTargets, ['beta']);
    assert.equal(requests.length, 2, 'a rejected batch must not partly dispatch');

    requests.length = 0;
    expectedConcurrent = 1;
    const partial = await run({
      tasks: [
        { toAgentId: 'alpha', prompt: 'task A' },
        { toAgentId: 'gamma', prompt: 'task C' },
      ],
    });
    assert.match(partial.content[0].text, /## gamma — failed\nDelegation failed: DELEGATION_LIMIT/);
    assert.equal(partial.details.isError, false);
    assert.equal(partial.details.requiresMainDecision, false);
    assert.deepEqual(partial.details.presentations, [cardFor('alpha')]);
    const uncertain = await singleTool.execute('failed', { toAgentId: 'uncertain', prompt: 'possible side effects' });
    assert.equal(uncertain.details.requiresMainDecision, true);
    assert.deepEqual((await singleTool.execute('duplicate', { toAgentId: 'uncertain', prompt: 'again' })).details.blockedTargets, ['uncertain']);
    assert.deepEqual((await singleTool.execute('still-pending', { toAgentId: 'BETA', prompt: 'again' })).details.blockedTargets, ['BETA']);
    assert.equal(requests.length, 3);
    beginDelegationTurn(sessionId);
    assert.equal((await singleTool.execute('next-turn', { toAgentId: 'beta', prompt: 'confirmed' })).details.delegationStatus.status, 'needs_confirmation');
    const single = await makeDelegateAgentTool(sessionId, capability)
      .execute('single', { toAgentId: 'alpha', prompt: 'report once' });
    assert.deepEqual(single.details.presentations, [cardFor('alpha')]);
    const { handleEvent } = await import('../dist/controllers/prompt.controller.js');
    const events = [];
    handleEvent({
      type: 'tool_execution_end', toolCallId: 'single', result: single, isError: false,
    }, sessionId, { v: 1 }, new Map([['single', 'delegate_agent']]), {}, {}, event => events.push(event));
    assert.deepEqual(events[0].presentations, [cardFor('alpha')]);
    assert.equal(events[0].details.presentations, undefined);
    const { projectSessionHistory } = await import('../dist/services/session-history.service.js');
    const [restored] = projectSessionHistory([{ type: 'message', id: 'result', message: {
      role: 'toolResult', toolName: 'delegate_agent', ...single,
    } }], sessionId);
    assert.deepEqual(restored.blocks.filter(block => block.type === 'toolPresentation').map(block => block.card), [cardFor('alpha')]);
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
    assert.equal(requests[0].message.metadata[DELEGATION_EXTENSION].toAgentId, AGENT_ID);
  } finally {
    await execution.finish();
    releaseHeld();
  }
});

test('delegate_agent progress keeps tool steps visible when the child streams blank text', async t => {
  const { makeDelegateAgentTool } = await import('../dist/tools/delegate.js');
  const sessionId = 'progress-session';
  await startA2aTestServer(t, async ({ publish, complete }) => {
    publish([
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
    ]);
    complete('workspace is empty');
  });
  const { startPromptExecution } = await import('../dist/services/prompt-execution.service.js');
  const execution = await startPromptExecution(sessionId, { runId: 'progress-parent' });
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
  }
});

test('delegate_agent tells the caller which changed files were not delivered', async t => {
  const { makeDelegateAgentTool } = await import('../dist/tools/delegate.js');
  const sessionId = 'undelivered-session';
  await startA2aTestServer(t, async ({ publish, complete }) => {
    publish([
      { type: 'delegation_start' },
      { type: 'text_delta', delta: 'wrote the report' },
      { type: 'tool_end', toolName: 'delegate_status', toolCallId: 't1', isError: false, details: { delegateStatus: { status: 'success', summary: 'done' } } },
      { type: 'done' },
      { type: 'delegation_end', undeliveredFiles: ['out/report.md', 42] },
    ]);
    complete('');
  });

  const { startPromptExecution } = await import('../dist/services/prompt-execution.service.js');
  const execution = await startPromptExecution(sessionId, { runId: 'undelivered-parent' });
  try {
    const result = await makeDelegateAgentTool(sessionId, () => 'cap-token').execute('call-u', { toAgentId: 'alpha', prompt: 'write' });
    const text = result.content.map(part => part.text).join('');
    assert.match(text, /\[Not delivered\][^\n]*out\/report\.md/);
    assert.doesNotMatch(text, /42/);
  } finally {
    await execution.finish();
  }
});

test('a standard A2A final reply completes delegation without a proprietary status tool', async t => {
  const { makeDelegateAgentTool } = await import('../dist/tools/delegate.js');
  const { startPromptExecution } = await import('../dist/services/prompt-execution.service.js');
  const sessionId = 'public-card-parent';
  await startA2aTestServer(t, async ({ publish, complete }) => {
    publish([{ type: 'delegation_end', result: 'read the CSV', standardCompleted: true }]);
    complete('');
  });

  const execution = await startPromptExecution(sessionId, { runId: 'public-card-run' });
  try {
    const outcome = await makeDelegateAgentTool(sessionId, () => 'cap-token').execute('ask', { toAgentId: 'partner', prompt: 'Read the attachment' });
    assert.match(outcome.content[0].text, /read the CSV/);
    assert.doesNotMatch(outcome.content[0].text, /needs confirmation|must submit a valid structured report/i);
  } finally { await execution.finish(); }
});

test('a managed text-only reply requires confirmation without attributing it to the target', async t => {
  const { makeDelegateAgentTool, beginDelegationTurn } = await import('../dist/tools/delegate.js');
  const { startPromptExecution } = await import('../dist/services/prompt-execution.service.js');
  const sessionId = 'missing-managed-handoff';
  const { requests } = await startA2aTestServer(t, async ({ publish, complete }) => {
    publish([{ type: 'text_delta', delta: 'My reply' }, { type: 'delegation_end', result: 'My reply' }]);
    complete();
  });
  const active = await startPromptExecution(sessionId, { runId: 'missing-status' });
  const call = () => makeDelegateAgentTool(sessionId, () => 'cap-token').execute('ask', { toAgentId: 'map', prompt: 'Review' });
  try {
    assert.equal((await call()).details.delegationStatus.status, 'needs_confirmation');
    const blocked = await call();
    assert.ok(blocked.details.blockedByDelegateStatus);
    assert.match(blocked.content[0].text, /did not submit a valid delegation status/);
    assert.doesNotMatch(blocked.content[0].text, /agent map reported needs_confirmation/i);
    assert.equal(requests.length, 1, 'never rerun dispatched work on a missing handoff');
  } finally { beginDelegationTurn(sessionId); await active.finish(); }
});
