import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { testPolicy } from './helpers/test-env.mjs';

test('delegate_agent resumes the same Orchestrator stream and deduplicates replayed events', async t => {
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
  app.post('/a2a/delegations/stream', (req, res) => {
    requests.push(req.body);
    assert.equal(req.get('x-delegation-capability'), 'test-capability');
    res.set('Content-Type', 'text/event-stream');
    res.flushHeaders();
    if (requests.length === 1) {
      res.write(frames[0]);
      res.write(frames[1]);
      setImmediate(() => res.destroy());
      return;
    }
    res.end(frames.join(''));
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
  } finally {
    await execution.finish();
  }
});
