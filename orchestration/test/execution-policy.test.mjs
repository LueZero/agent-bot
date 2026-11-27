import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { parsePolicy, restrictPolicy, runDeadline, policyRevision, failureCode, failureMessage } from '../src/utils/execution-policy.ts';
import * as runnerPolicy from '../container/runner/src/utils/execution-policy.ts';

const baseline = JSON.parse(await fs.readFile(new URL('../agents/runtime-policy.json', import.meta.url), 'utf8'));

test('transport failures map to product codes without leaking internal endpoints on both sides', () => {
  const refused = Object.assign(new Error('request to http://10.0.0.9:9999/sessions/x/prompt failed, reason: '), { code: 'ECONNREFUSED' });
  const undiciRefused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const premature = Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
  const undiciTerminated = Object.assign(new TypeError('terminated'), { cause: { code: 'UND_ERR_SOCKET' } });
  const timedOut = AbortSignal.abort(new Error('TIMEOUT'));
  for (const side of [{ failureCode, failureMessage }, runnerPolicy]) {
    assert.equal(side.failureCode(refused), 'TARGET_UNAVAILABLE');
    assert.equal(side.failureCode(undiciRefused), 'TARGET_UNAVAILABLE');
    assert.doesNotMatch(side.failureMessage('TARGET_UNAVAILABLE', refused), /10\.0\.0\.9/);
    assert.equal(side.failureCode(premature), 'STREAM_INCOMPLETE');
    assert.equal(side.failureCode(undiciTerminated), 'STREAM_INCOMPLETE');
    // A deadline abort surfaces as DOMException "operation was aborted"; the code must stay TIMEOUT.
    assert.equal(side.failureCode(new DOMException('The operation was aborted.', 'AbortError'), timedOut), 'TIMEOUT');
    assert.doesNotMatch(side.failureMessage('TIMEOUT', new Error('The operation was aborted.')), /aborted\.$/);
    assert.equal(side.failureCode(Object.assign(new Error('x'), { code: 'SESSION_BUSY' })), 'SESSION_BUSY');
  }
});

test('Orchestrator and Runner retain existing wire revisions and cannot relax each other', () => {
  const upstream = {
    schemaVersion: 1, runTimeoutMs: 1000, connectTimeoutMs: 500,
    modelRequestTimeoutMs: 300000, modelIdleTimeoutMs: 300000, compactionTimeoutMs: 300000,
    cancelGraceMs: 4000, delegationTimeoutMs: 1740000, modelMaxRetries: 3, retryBaseDelayMs: 2000,
  };
  const downstream = { ...upstream, runTimeoutMs: 2000, connectTimeoutMs: 250, modelMaxRetries: 2, retryBaseDelayMs: 4000 };
  const expected = { ...upstream, connectTimeoutMs: 250, modelMaxRetries: 2, retryBaseDelayMs: 4000 };
  const orchestratorPolicy = { parsePolicy, restrictPolicy, runDeadline, policyRevision };
  for (const [sender, receiver] of [[orchestratorPolicy, runnerPolicy], [runnerPolicy, orchestratorPolicy]]) {
    const wire = JSON.parse(JSON.stringify(sender.parsePolicy(upstream)));
    assert.equal(receiver.policyRevision(wire), '631c769203ee43de');
    const effective = receiver.restrictPolicy(downstream, wire);
    assert.deepEqual(effective, expected);
    assert.equal(receiver.policyRevision(effective), '05285157a9a1f792');
    assert.equal(receiver.policyRevision(effective), sender.policyRevision(expected));
    const reordered = Object.fromEntries(Object.entries(expected).reverse());
    assert.equal(receiver.policyRevision(reordered), sender.policyRevision(expected));
    assert.equal(receiver.runDeadline(effective, 1600, 'prompt', 1000), 1600);
    for (const patch of [
      { schemaVersion: 2 }, { unexpected: 1 }, { runTimeoutMs: 0 },
      { modelMaxRetries: 11 }, { retryBaseDelayMs: 86400000, modelMaxRetries: 10 },
    ]) {
      assert.throws(() => receiver.parsePolicy({ ...wire, ...patch }), { code: 'POLICY_INVALID', phase: 'configuration' });
    }
  }
});

test('execution policies reject unsafe values and incoming limits can only tighten local policy', async () => {
  for (const patch of [
    { runTimeoutMs: 0 }, { connectTimeoutMs: -1 }, { modelIdleTimeoutMs: 1.5 },
    { runTimeoutMs: Number.MAX_SAFE_INTEGER }, { unexpected: 10 },
    { modelMaxRetries: 11 }, { retryBaseDelayMs: 86400000, modelMaxRetries: 10 },
  ]) assert.throws(() => parsePolicy({ ...baseline, ...patch }), { code: 'POLICY_INVALID' });
  const policy = restrictPolicy(baseline, { ...baseline, runTimeoutMs: 86400000, modelMaxRetries: 1, retryBaseDelayMs: 1 });
  assert.equal(policy.runTimeoutMs, baseline.runTimeoutMs);
  assert.equal(policy.modelMaxRetries, 1);
  assert.equal(policy.retryBaseDelayMs, baseline.retryBaseDelayMs);
  assert.equal(runDeadline(policy, 1050, 'prompt', 1000), 1050);
  assert.throws(() => runDeadline(policy, 999, 'prompt', 1000), { code: 'TIMEOUT' });
  const { issueDelegationCapability, verifyDelegationCapability } = await import('../src/orchestrator/delegation-capability.ts');
  const deadlineAt = Date.now() + 3600000;
  const token = issueDelegationCapability({ sessionId: 'p', agentId: 'a', userId: 'u1', runId: 'longer-run', deadlineAt });
  assert.equal(verifyDelegationCapability(token).expiresAt, deadlineAt, 'Run grants must not silently retain a 30-minute lifetime');
});

test('central policy reaches direct, compact, A2A and bounded controls without hidden route defaults', async t => {
  const express = (await import('express')).default;
  const { buildMessagesRouter } = await import('../src/routes/messages.ts');
  const { buildA2ARouter } = await import('../src/routes/a2a.ts');
  const { issueDelegationCapability } = await import('../src/orchestrator/delegation-capability.ts');
  const { startDelegation } = await import('./helpers/a2a-client.mjs');
  const { serveExecutionPolicy } = await import('../src/orchestrator/execution-policy.ts');
  const { forwardDownload } = await import('../src/utils/request-lifecycle.ts');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-policy-test-'));
  const filename = path.join(root, 'policy.json');
  const previous = process.env.EXECUTION_POLICY_FILE;
  process.env.EXECUTION_POLICY_FILE = filename;
  const policy = { ...baseline, runTimeoutMs: 250, compactionTimeoutMs: 120, connectTimeoutMs: 70 };
  await fs.writeFile(filename, JSON.stringify(policy));
  const servers = [];
  t.after(async () => {
    if (previous === undefined) delete process.env.EXECUTION_POLICY_FILE;
    else process.env.EXECUTION_POLICY_FILE = previous;
    for (const server of servers.reverse()) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  const listen = async app => {
    const server = app.listen(0, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
  };
  const received = [];
  const aborts = [];
  const runner = express();
  runner.use(express.json());
  runner.post('/sessions/:id/prompt/stream', (req, _res) => { received.push(req.body); });
  runner.post('/sessions/:id/compact/stream', (req, res) => {
    received.push(req.body);
    res.set('Content-Type', 'text/event-stream').flushHeaders();
  });
  runner.post('/sessions/:id/abort', (req, res) => { aborts.push(req.body.runId); res.json({ stopped: true }); });
  runner.post('/sessions/:id/steer', (_req, _res) => {});
  runner.post('/sessions/:id/follow-up', (_req, res) => res.status(409).json({ error: 'Run ended' }));
  runner.get('/file', (_req, res) => { res.set('Content-Length', '100'); res.write('partial'); });
  const decoded = 'complete generated report\n'.repeat(40);
  runner.get('/compressed', (_req, res) => {
    res.set('Content-Encoding', 'gzip').send(gzipSync(decoded));
  });
  const endpoint = await listen(runner);
  const record = { sessionId: 'parent', agentId: 'main', mode: 'direct', userId: 'u1', agentEndpoint: endpoint };
  const store = {
    get: () => record, getByAgent: () => record,
    readRun: async () => ({ policy }),
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { userId: 'u1' }; next(); });
  app.get('/policy', serveExecutionPolicy);
  app.get('/file', (_req, res) => forwardDownload(`${endpoint}/file`, {}, res));
  app.get('/compressed', (_req, res) => forwardDownload(`${endpoint}/compressed`, {}, res));
  app.use('/api/messages', buildMessagesRouter(store, {}));
  const delegated = [];
  const registry = {
    get: id => ({ id, endpoint, delegation: { enabled: true, maxParallel: 2 } }),
    getA2A: id => ({ id, endpoint }),
  };
  app.use('/a2a', buildA2ARouter({
    callStream: async (req, emit) => {
      delegated.push(req);
      emit({ type: 'delegation_end' });
      return { status: 'done' };
    },
  }, registry, store));
  const base = await listen(app);
  const post = (route, body, headers = {}) => fetch(`${base}${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const common = { sessionId: 'parent', message: 'task', runId: 'controlled' };
  const response = await (await fetch(`${base}/policy`)).json();
  assert.equal(response.revision, policyRevision(policy));
  assert.equal(response.client.controlTimeoutMs, policy.connectTimeoutMs + 3000);
  const start = Date.now();
  assert.match(await (await post('/api/messages/send', common)).text(), /CONNECT_TIMEOUT/);
  assert.ok(Date.now() - start >= 50);
  assert.ok(Date.now() - start < 1500);
  assert.deepEqual(received[0].executionPolicy, policy);
  assert.ok(aborts.includes('controlled'));
  assert.match(await (await post('/api/messages/compact', { ...common, runId: 'compact' })).text(), /TIMEOUT/);
  assert.ok(aborts.includes('compact'));
  assert.equal((await post('/api/messages/steer', common)).status, 502);
  assert.equal((await post('/api/messages/follow-up', common)).status, 409);
  const capability = issueDelegationCapability({ sessionId: 'parent', agentId: 'main', userId: 'u1' });
  assert.equal((await fetch(`${base}/a2a/runtime-policy`, { headers: { 'X-Delegation-Capability': capability } })).status, 403);
  const a2a = await startDelegation(base, {
    fromSessionId: 'parent', fromAgentId: 'main', toAgentId: 'other', prompt: 'task',
    executionPolicy: { ...baseline, runTimeoutMs: 100 },
  }, { 'X-Delegation-Capability': capability });
  assert.equal((await a2a.done).state, 3);
  assert.equal(delegated[0].executionPolicy.runTimeoutMs, 100);
  assert.equal(delegated[0].executionPolicy.connectTimeoutMs, 70);
  const compressed = await fetch(`${base}/compressed`);
  assert.equal(await compressed.text(), decoded);
  // Forwarded workspace files without a disposition are still forced to download, never rendered inline.
  assert.equal(compressed.headers.get('content-disposition'), 'attachment; filename="compressed"');
  assert.equal(compressed.headers.get('x-content-type-options'), 'nosniff');
  const file = await fetch(`${base}/file`);
  await assert.rejects(file.text(), /terminated|aborted|premature/i);
  await fs.writeFile(filename, JSON.stringify({ ...policy, runTimeoutMs: 0 }));
  assert.equal((await fetch(`${base}/policy`)).status, 503);
  assert.equal((await post('/api/messages/send', common)).status, 503);
  assert.equal(received.length, 2);
});
