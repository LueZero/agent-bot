import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import { testPolicy, policyCacheFile, restorePolicyCache } from './helpers/test-env.mjs';
import { policyRevision } from '../dist/utils/execution-policy.js';

test('policy admission uses verified disk cache only for outages, never invalid policy or credentials', async t => {
  const { resolveExecutionPolicy } = await import('../dist/services/execution-policy.service.js');
  const { setOrchestratorUrl } = await import('../dist/config.js');
  let status = 200;
  let body = { policy: testPolicy, revision: policyRevision(testPolicy) };
  const server = createServer((_req, res) => {
    res.writeHead(status);
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  setOrchestratorUrl(`http://127.0.0.1:${server.address().port}`);
  try {
    await fs.rm(policyCacheFile);
    status = 503;
    body = '<html>unavailable</html>';
    await assert.rejects(resolveExecutionPolicy(), { code: 'POLICY_UNAVAILABLE' });
    const rejected = await runnerFixture(t, {}, 'admission');
    assert.equal((await rejected.start('prompt/stream')).status, 503);
    assert.equal(rejected.execution(), undefined);
    assert.equal(rejected.entry.promptRun, undefined);
    status = 200;
    body = { policy: testPolicy, revision: policyRevision(testPolicy) };
    const current = await resolveExecutionPolicy();
    assert.equal(current.source, 'central');
    assert.ok((await fs.readFile(policyCacheFile, 'utf8')).includes(current.revision));
    status = 503;
    const restarted = await import(`../dist/services/execution-policy.service.js?restart=${Date.now()}`);
    assert.equal((await restarted.resolveExecutionPolicy()).source, 'verified-cache');
    for (const invalid of ['{broken', 'null', JSON.stringify({ policy: { ...testPolicy, runTimeoutMs: 0 } })]) {
      status = 200;
      body = invalid;
      await assert.rejects(resolveExecutionPolicy(), { code: 'POLICY_INVALID' });
    }
    for (const denied of [401, 403]) {
      status = denied;
      body = 'not JSON';
      await assert.rejects(resolveExecutionPolicy(), { code: 'POLICY_REJECTED' });
    }
    status = 503;
    body = { code: 'POLICY_INVALID' };
    await assert.rejects(resolveExecutionPolicy(), { code: 'POLICY_REJECTED' });
  } finally {
    setOrchestratorUrl('http://127.0.0.1:1');
    restorePolicyCache();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

async function runnerFixture(t, policy, mode) {
  const express = (await import('express')).default;
  const { SettingsManager } = await import('@earendil-works/pi-coding-agent');
  const { sessions } = await import('../dist/session-manager.js');
  const { getPromptExecution } = await import('../dist/services/prompt-execution.service.js');
  const { createPromptRouter } = await import('../dist/routes/prompt.routes.js');
  const { createSessionRouter } = await import('../dist/routes/session.routes.js');
  const id = `policy-${mode}-${Date.now()}`;
  const listeners = new Set();
  const emit = event => listeners.forEach(listener => listener(event));
  let release;
  let started;
  let queued = 0;
  const ready = new Promise(resolve => { started = resolve; });
  const entry = {
    userId: 'u1', mode: 'direct', createdAt: Date.now(), lastUsedAt: Date.now(),
    sm: SettingsManager.inMemory(),
    session: {
      messages: [],
      subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      prompt: async () => {
        started();
        if (mode === 'model') getPromptExecution(id).modelRequest();
        if (mode === 'auto-compaction') emit({ type: 'compaction_start', reason: 'threshold' });
        await new Promise(resolve => { release = resolve; });
      },
      compact: async () => {
        started();
        emit({ type: 'compaction_start', reason: 'manual' });
        await new Promise(resolve => { release = resolve; });
      },
      abortCompaction: () => { if (mode !== 'stubborn') release?.(); },
      abort: async () => { if (mode !== 'stubborn') release?.(); },
      steer: async () => { queued++; },
      followUp: async () => { queued++; },
    },
  };
  sessions.set(id, entry);
  const app = express();
  app.use(express.json());
  app.use(createPromptRouter({ agentConfig: { provider: 'test', model: 'test' } }));
  app.use(createSessionRouter());
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/sessions/${id}`;
  const post = (suffix, body = {}) => fetch(`${base}/${suffix}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  t.after(async () => {
    release?.();
    const execution = getPromptExecution(id);
    if (execution) await execution.done;
    sessions.delete(id);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return {
    id, entry, ready, emit, post, queued: () => queued, release: () => release?.(),
    execution: () => getPromptExecution(id),
    start: suffix => post(suffix, { message: 'task', runId: 'policy-run', executionPolicy: { ...testPolicy, ...policy } }),
    state: async () => (await fetch(`${base}/runs/policy-run`)).json(),
  };
}

test('model idle watchdog ignores tool time and each Run keeps its policy and SDK retry snapshot', async t => {
  const f = await runnerFixture(t, { modelIdleTimeoutMs: 100, modelMaxRetries: 1, modelRequestTimeoutMs: 700 }, 'tool');
  const response = await f.start('prompt/stream');
  const body = response.text();
  await f.ready;
  const execution = f.execution();
  assert.equal(f.entry.sm.getRetrySettings().maxRetries, 1);
  assert.equal(f.entry.sm.getProviderRetrySettings().timeoutMs, 700);
  execution.modelRequest();
  f.emit({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'test', args: {} });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(execution.abortReason, undefined, 'long tool execution is not model idle');
  const oldRevision = execution.record.policyRevision;
  const changed = { ...testPolicy, modelIdleTimeoutMs: 20 };
  await fs.writeFile(policyCacheFile, JSON.stringify({ policy: changed, revision: policyRevision(changed), verifiedAt: Date.now() }));
  t.after(restorePolicyCache);
  assert.equal(execution.record.policy.modelIdleTimeoutMs, 100);
  assert.equal(execution.record.policyRevision, oldRevision);
  assert.ok(Object.isFrozen(execution.record.policy));
  const started = Date.now();
  execution.modelRequest();
  await new Promise(resolve => setTimeout(resolve, 60));
  execution.observe({ type: 'message_update' });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(execution.abortReason, undefined, 'model progress resets the idle clock');
  execution.observe({ type: 'message_update' });
  assert.match(await body, /MODEL_IDLE_TIMEOUT/);
  assert.ok(Date.now() - started >= 200);
  const state = await f.state();
  assert.equal(state.status, 'timed_out');
  assert.equal(state.errorPhase, 'model');
  const { startPromptExecution } = await import('../dist/services/prompt-execution.service.js');
  const next = await startPromptExecution('changed-policy', { runId: 'next-run' });
  assert.equal(next.record.policy.modelIdleTimeoutMs, 20);
  await next.finish();
});

test('sync automatic compaction and manual compaction share bounded Run cancellation', async t => {
  for (const [mode, route] of [['auto-compaction', 'prompt'], ['manual', 'compact/stream']]) {
    await t.test(mode, async child => {
      const f = await runnerFixture(child, { compactionTimeoutMs: 100, runTimeoutMs: 2000 }, mode);
      const started = Date.now();
      const response = await f.start(route);
      const body = await response.text();
      assert.match(body, /TIMEOUT/);
      assert.ok(Date.now() - started >= 80);
      assert.ok(Date.now() - started < 1500);
      assert.equal((await f.state()).status, 'timed_out');
      assert.equal((await f.state()).errorPhase, 'compaction');
    });
  }
});

test('uncooperative Runs close the client response after grace without releasing the Session lock', async t => {
  const { promptProcessingLock } = await import('../dist/services/prompt-lock.service.js');
  const f = await runnerFixture(t, { runTimeoutMs: 150, cancelGraceMs: 60 }, 'stubborn');
  const started = Date.now();
  const response = await f.start('prompt/stream');
  assert.match(await response.text(), /STOP_UNCONFIRMED/);
  assert.ok(Date.now() - started >= 180);
  assert.ok(Date.now() - started < 1500);
  assert.equal((await f.state()).status, 'cancelling');
  assert.equal(promptProcessingLock.has(f.id), true);
  assert.equal((await f.post('compact/stream', { runId: 'wrong' })).status, 409);
  const execution = f.execution();
  f.release();
  await execution.done;
  assert.equal((await f.state()).status, 'timed_out');
});

test('steer and follow-up require the active Run, and manual compaction cancels on disconnect', async t => {
  const f = await runnerFixture(t, { connectTimeoutMs: 50 }, 'manual');
  const response = await f.start('prompt/stream');
  const body = response.text();
  for (const action of ['steer', 'follow-up']) {
    assert.equal((await f.post(action, { message: 'instruction', runId: 'old-run' })).status, 409);
    assert.equal((await f.post(action, { message: 'instruction', runId: 'policy-run' })).status, 200);
  }
  assert.equal(f.queued(), 2);
  f.entry.session.steer = () => new Promise(() => {});
  const hungControl = await f.post('steer', { message: 'instruction', runId: 'policy-run' });
  assert.equal(hungControl.status, 504);
  assert.equal((await hungControl.json()).code, 'CONTROL_TIMEOUT');
  await f.post('abort', { runId: 'policy-run' });
  await body;
  const compact = await f.post('compact/stream', { runId: 'compact-disconnect' });
  const execution = f.execution();
  await compact.body.cancel();
  await execution.done;
  assert.equal(execution.record.status, 'cancelled');
});

test('synchronous prompt reports an unconfirmed stop as HTTP 504, not a successful result', async t => {
  const f = await runnerFixture(t, { runTimeoutMs: 150, cancelGraceMs: 60 }, 'stubborn');
  const response = await f.start('prompt');
  assert.equal(response.status, 504);
  const error = await response.json();
  assert.equal(error.code, 'STOP_UNCONFIRMED');
  assert.equal(error.stopConfirmed, false);
  assert.equal((await f.state()).status, 'cancelling');
});

test('direct foreground subagents inherit deadlines while explicit background tasks stay independent', async () => {
  const { managedSubagentTool } = await import('../dist/tools/managed-subagent.js');
  const { startPromptExecution } = await import('../dist/services/prompt-execution.service.js');
  const execution = await startPromptExecution('direct-subagent', { runId: 'foreground', deadlineAt: Date.now() + 1000 });
  const calls = [];
  const tool = managedSubagentTool({
    name: 'subagent', label: 'subagent', description: '', parameters: {},
    execute: async (_id, params) => { calls.push(params); return { content: [] }; },
  }, 'direct-subagent', 2, false);
  try {
    await tool.execute('foreground', { agent: 'scout', timeoutMs: 60000 });
    assert.ok(calls[0].timeoutMs <= 1000);
    assert.equal(calls[0].async, false);
    await tool.execute('background', { async: true, agent: 'scout', timeoutMs: 60000 });
    assert.equal(calls[1].async, true);
    assert.equal(calls[1].timeoutMs, 60000);
  } finally { await execution.finish(); }
});

test('agent discovery uses the active Run budget through the response body and accepts cancellation', async () => {
  const { makeListAgentsTool } = await import('../dist/tools/list-agents.js');
  const { startPromptExecution } = await import('../dist/services/prompt-execution.service.js');
  const { setOrchestratorUrl } = await import('../dist/config.js');
  const execution = await startPromptExecution('directory-policy', {
    runId: 'directory', executionPolicy: { ...testPolicy, connectTimeoutMs: 75 },
  });
  let stall = false;
  const skills = [
    { id: 'inspection', name: 'Inspection', description: 'Inspect the supplied observations.', tags: ['quality'], examples: ['Explain a drift in these readings.'] },
    { id: 'summary', name: 'Summary', description: 'Summarize a report.' },
  ];
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (stall) res.write('[');
    else res.end(JSON.stringify([{ id: 'worker', name: 'Worker', remote: true, skills }]));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  setOrchestratorUrl(`http://127.0.0.1:${server.address().port}`);
  const tool = makeListAgentsTool('directory-policy', () => 'test-capability');
  try {
    const result = await tool.execute('directory', {});
    assert.deepEqual(JSON.parse(result.content[0].text), [{ id: 'worker', name: 'Worker', location: 'remote', skills }]);
    stall = true;
    const started = Date.now();
    assert.equal((await tool.execute('stalled-directory', {})).details.isError, true);
    assert.ok(Date.now() - started >= 50);
    assert.ok(Date.now() - started < 1500, 'must use the 75 ms Run policy, not the legacy 5 seconds');
    const cancelled = new AbortController();
    cancelled.abort(new Error('directory cancelled'));
    const aborted = await tool.execute('cancelled-directory', {}, cancelled.signal);
    assert.equal(aborted.details.isError, true);
    assert.match(aborted.content[0].text, /directory cancelled/);
  } finally {
    setOrchestratorUrl('http://127.0.0.1:1');
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await execution.finish();
  }
  const ended = await tool.execute('ended-directory', {});
  assert.equal(ended.details.isError, true);
  assert.match(ended.content[0].text, /active owning Run/);
});
