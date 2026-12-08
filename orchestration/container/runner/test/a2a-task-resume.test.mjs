import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { testPolicy } from './helpers/test-env.mjs';

test('delegate_agent resumes the same run, deduplicates replay and detaches on the terminal frame without EOF', async t => {
  const express = (await import('express')).default;
  const { setOrchestratorUrl } = await import('../dist/config.js');
  const { policyRevision } = await import('../dist/utils/execution-policy.js');
  const { startPromptExecution } = await import('../dist/services/prompt-execution.service.js');
  const { makeDelegateAgentTool } = await import('../dist/tools/delegate.js');
  const app = express();
  app.use(express.json());
  app.get('/a2a/runtime-policy', (_req, res) => res.json({
    policy: testPolicy,
    revision: policyRevision(testPolicy),
  }));

  const frames = [
    { type: 'delegation_start', eventSequence: 0 },
    { type: 'text_delta', delta: 'recovered output', eventSequence: 1 },
    {
      type: 'tool_end',
      toolName: 'delegate_status',
      isError: false,
      details: { delegateStatus: { status: 'success', summary: 'Task completed' } },
      eventSequence: 2,
    },
    { type: 'delegation_end', result: 'recovered output', eventSequence: 3 },
  ].map(event => `id: ${event.eventSequence}\ndata: ${JSON.stringify(event)}\n\n`);
  const requests = [];
  let serverEnded = false;
  let notifyDetached;
  const detached = new Promise(resolve => { notifyDetached = resolve; });
  app.post('/a2a/delegations/stream', (req, res) => {
    requests.push(req.body);
    assert.equal(req.get('x-delegation-capability'), 'test-capability');
    res.set('Content-Type', 'text/event-stream');
    res.flushHeaders();
    if (requests.length === 1) {
      res.write(frames[0]);
      res.write(frames[1]);
      res.write('data: {"type":"done"}\n\n');
      setImmediate(() => res.destroy());
      return;
    }
    const deadline = setTimeout(() => { serverEnded = true; res.end(); }, 3000);
    res.once('close', () => { clearTimeout(deadline); notifyDetached(); });
    res.write(frames.join('').replaceAll('\n', '\r\n'));
  });

  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  setOrchestratorUrl(baseUrl);
  t.after(() => new Promise(resolve => {
    setOrchestratorUrl('http://127.0.0.1:1');
    server.closeAllConnections();
    server.close(resolve);
  }));

  const sessionId = 'resume-parent';
  const execution = await startPromptExecution(sessionId, { runId: 'resume-parent-run' });
  try {
    const outcome = await makeDelegateAgentTool(sessionId, () => 'test-capability')
      .execute('resume-call', { toAgentId: 'specialist', prompt: 'continue after a connection loss' });
    assert.equal(requests.length, 2);
    assert.equal(requests[0].runId, requests[1].runId);
    assert.equal(requests[0].fromSessionId, sessionId);
    assert.match(outcome.content[0].text, /recovered output/);
    assert.equal(outcome.content[0].text.match(/recovered output/g)?.length, 1);
    assert.doesNotMatch(outcome.content[0].text, /STREAM_INCOMPLETE|Delegation failed/);
    await detached;
    assert.equal(serverEnded, false, 'the Runner must close the response body after handoff');
  } finally {
    await execution.finish();
  }
});

test('delegate_agent returns a permanent gateway rejection without retrying it', async t => {
  const { setOrchestratorUrl } = await import('../dist/config.js');
  const { startPromptExecution } = await import('../dist/services/prompt-execution.service.js');
  const { makeDelegateAgentTool } = await import('../dist/tools/delegate.js');
  const execution = await startPromptExecution('denied-parent', { runId: 'denied-run' });
  let posts = 0;
  const server = createServer((req, res) => {
    if (req.url === '/a2a/delegations/stream') posts++;
    res.writeHead(403, { 'Content-Type': 'application/json' }).end('{"code":"CAPABILITY_INVALID"}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  setOrchestratorUrl(`http://127.0.0.1:${server.address().port}`);
  t.after(async () => {
    setOrchestratorUrl('http://127.0.0.1:1');
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await execution.finish();
  });
  const result = await makeDelegateAgentTool('denied-parent', () => 'fixture').execute('call', { toAgentId: 'worker', prompt: 'task' });
  assert.equal(result.details.isError, true);
  assert.match(result.content[0].text, /CAPABILITY_INVALID/);
  assert.equal(posts, 1);
});
