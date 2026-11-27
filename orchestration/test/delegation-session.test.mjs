import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'node:http';

test('delegation capabilities and child session trees enforce lifecycle boundaries', async () => {
  const sessionRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-delegation-session-'));
  process.env.SESSION_ROOT = sessionRoot;
  process.env.DELEGATION_CAPABILITY_SECRET = 'test-delegation-capability-secret';

  try {
    const {
      issueDelegationCapability,
      verifyDelegationCapability,
      makeChildSessionId,
      isValidSessionId,
    } = await import('../src/orchestrator/delegation-capability.ts');
    const { SessionStore } = await import('../src/session/session-store.ts');
    const { buildSessionsRouter } = await import('../src/routes/sessions.ts');

    const grant = { sessionId: 'root', agentId: 'main', userId: 'user-1' };
    const token = issueDelegationCapability(grant, 60_000);
    const verified = verifyDelegationCapability(token);
    assert.ok(verified && verified.expiresAt > Date.now());
    assert.equal(verified.sessionId, grant.sessionId);
    assert.equal(verified.agentId, grant.agentId);
    assert.equal(verified.userId, grant.userId);
    assert.equal(verifyDelegationCapability(`${token}x`), undefined);
    assert.equal(verifyDelegationCapability(issueDelegationCapability(grant, -1)), undefined);

    const childId = makeChildSessionId('root', 'agent/one');
    assert.equal(isValidSessionId(childId), true);
    assert.equal(isValidSessionId('bad/session'), false);

    const oldRecord = (agentId) => ({
      sessionId: 'root',
      userId: 'user-1',
      agentId,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      status: 'active',
      turnCount: 0,
      tokenUsage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalCostUsd: 0,
      },
    });
    await fs.writeFile(
      path.join(sessionRoot, 'sessions.json'),
      JSON.stringify([oldRecord('main'), oldRecord('worker')]),
    );

    const store = new SessionStore();
    await store.init();
    assert.equal(store.getByAgent('root', 'main').mode, 'direct');
    assert.equal(store.getByAgent('root', 'worker').mode, 'legacy');
    await store.markDeleted('late-session-create');
    const restartedStoreWithTombstone = new SessionStore();
    await restartedStoreWithTombstone.init();
    assert.equal(restartedStoreWithTombstone.wasDeleted('late-session-create'), true);
    await assert.rejects(
      restartedStoreWithTombstone.create({ sessionId: 'late-session-create', userId: 'user-1', agentId: 'main' }),
      /already deleted/,
    );

    const historyServer = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify([{ role: 'assistant', content: 'delegated history' }]));
    });
    await new Promise(resolve => historyServer.listen(0, '127.0.0.1', resolve));
    const historyAddress = historyServer.address();
    const historyEndpoint = `http://127.0.0.1:${historyAddress.port}`;

    await store.create({
      sessionId: childId,
      userId: 'user-1',
      agentId: 'agent/one',
      agentEndpoint: historyEndpoint,
      mode: 'delegated',
      parentSessionId: 'root',
      parentAgentId: 'main',
    });
    assert.equal(store.getTree('root').length, 3);

    const express = (await import('express')).default;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.auth = { userId: 'user-1', roles: ['user'] };
      next();
    });
    app.use('/api/sessions', buildSessionsRouter(store));
    const apiServer = app.listen(0, '127.0.0.1');
    await new Promise(resolve => apiServer.once('listening', resolve));
    const apiAddress = apiServer.address();
    const apiBase = `http://127.0.0.1:${apiAddress.port}/api/sessions/${childId}`;
    try {
      const historyResponse = await fetch(`${apiBase}/messages?agentId=agent%2Fone`);
      assert.equal(historyResponse.status, 200);
      assert.deepEqual(await historyResponse.json(), [{ role: 'assistant', content: 'delegated history' }]);

      const sendResponse = await fetch(`${apiBase}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'must not mutate delegated history' }),
      });
      assert.equal(sendResponse.status, 403);

      const createResponse = await fetch('http://127.0.0.1:' + apiAddress.port + '/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'agent/one', sessionId: childId }),
      });
      assert.equal(createResponse.status, 403);
    } finally {
      await new Promise(resolve => apiServer.close(resolve));
      await new Promise(resolve => historyServer.close(resolve));
    }

    // A local child whose Runner is briefly unreachable keeps the tree in "deleting" until a retry succeeds;
    // a cross-host A2A child has no remote deletion yet and is removed locally only.
    const localChildId = makeChildSessionId('cascade-parent', 'main');
    const remoteChildId = makeChildSessionId('cascade-parent', 'remote');
    let failRunner = true;
    const runnerDeletes = [];
    const runnerApp = express();
    runnerApp.delete('/sessions/:id', (req, res) => {
      if (failRunner) return res.status(503).json({ error: 'temporary outage' });
      runnerDeletes.push(req.params.id);
      res.json({ deleted: true });
    });
    const { buildRunnerA2ACardJson } = await import('../container/runner/src/a2a/server.ts');
    let runnerBase;
    runnerApp.get('/.well-known/agent-card.json', (_req, res) => res.json(buildRunnerA2ACardJson(runnerBase, 'remote')));
    runnerApp.delete('/a2a/session/v1/contexts/:id', (req, res) => {
      if (failRunner) return res.status(503).json({ error: 'temporary outage' });
      runnerDeletes.push(req.params.id);
      res.json({ status: 'deleted' });
    });
    const runnerServer = runnerApp.listen(0, '127.0.0.1');
    await new Promise(resolve => runnerServer.once('listening', resolve));
    runnerBase = `http://127.0.0.1:${runnerServer.address().port}`;
    await store.create({ sessionId: 'cascade-parent', userId: 'user-1', agentId: 'worker', mode: 'direct', agentEndpoint: runnerBase });
    await store.create({
      sessionId: localChildId, userId: 'user-1', agentId: 'main', mode: 'delegated', parentSessionId: 'cascade-parent',
      agentEndpoint: `http://127.0.0.1:${runnerServer.address().port}`,
    });
    await store.create({
      sessionId: remoteChildId, userId: 'user-1', agentId: 'remote', mode: 'delegated', parentSessionId: 'cascade-parent',
      a2aCardUrl: runnerBase + '/.well-known/agent-card.json',
    });
    await store.recordRun(localChildId, 'saved-run', { status: 'done', runId: 'saved-run', result: 'retained' });
    const restoredStore = new SessionStore();
    await restoredStore.init();
    assert.equal((await restoredStore.readRun(localChildId, 'saved-run')).result, 'retained');
    const cascadeApp = express();
    cascadeApp.use((req, _res, next) => { req.auth = { userId: 'user-1', roles: ['user'] }; next(); });
    cascadeApp.use('/api/sessions', buildSessionsRouter(store));
    const cascadeServer = cascadeApp.listen(0, '127.0.0.1');
    await new Promise(resolve => cascadeServer.once('listening', resolve));
    try {
      const url = `http://127.0.0.1:${cascadeServer.address().port}/api/sessions/cascade-parent`;
      const pending = await fetch(url, { method: 'DELETE' });
      assert.equal(pending.status, 202);
      assert.equal((await pending.json()).status, 'deleting');
      assert.equal(store.getTree('cascade-parent').length, 3);
      assert.ok(store.getTree('cascade-parent').every(record => record.status === 'deleting'));
      assert.equal(store.get('cascade-parent').deletion.attempts, 1);
      const listed = await (await fetch(`http://127.0.0.1:${cascadeServer.address().port}/api/sessions`)).json();
      assert.equal(listed.some(session => session.id === 'cascade-parent' || session.sessionId === 'cascade-parent'), false);
      const blocked = await fetch(`${url}/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'late' }),
      });
      assert.equal(blocked.status, 409);
      assert.equal((await blocked.json()).code, 'SESSION_DELETING');
      failRunner = false;
      assert.equal((await fetch(url, { method: 'DELETE' })).status, 200);
      assert.deepEqual(new Set(runnerDeletes), new Set(['cascade-parent', localChildId, remoteChildId]), 'both local and remote contexts must confirm deletion');
      assert.equal(store.getTree('cascade-parent').length, 0);
      await assert.rejects(store.readRun(localChildId, 'saved-run'), { code: 'ENOENT' });
    } finally {
      for (const server of [cascadeServer, runnerServer]) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    }

    await store.delete('root');
    assert.equal(store.getTree('root').length, 0);

    // Startup sweep: Run records follow the session index.
    await store.create({ sessionId: 'kept', userId: 'user-1', agentId: 'main' });
    await store.recordRun('kept', 'run-1', { status: 'done' });
    const runsRoot = path.join(sessionRoot, 'runs');
    await fs.mkdir(path.join(runsRoot, 'orphan'));
    await fs.writeFile(path.join(runsRoot, 'orphan', 'run-1.json'), '{}');
    await fs.writeFile(path.join(runsRoot, 'kept', 'run-2.json.x.tmp'), '');
    await fs.writeFile(path.join(sessionRoot, 'sessions.json.x.tmp'), '');
    const swept = new SessionStore();
    await swept.init();
    assert.equal(swept.indexLoaded, true);
    assert.deepEqual(await fs.readdir(runsRoot), ['kept']);
    assert.deepEqual(await fs.readdir(path.join(runsRoot, 'kept')), ['run-1.json']);
    assert.equal((await fs.readdir(sessionRoot)).some(name => name.endsWith('.tmp')), false);
  } finally {
    await fs.rm(sessionRoot, { recursive: true, force: true });
  }
});

test('failed session creation removes the copy a slow runner may still create, but never a refused one', async () => {
  const sessionRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-session-create-'));
  const policyFile = path.join(sessionRoot, 'runtime-policy.json');
  await fs.writeFile(policyFile, JSON.stringify({
    schemaVersion: 1, runTimeoutMs: 60000, connectTimeoutMs: 200, modelRequestTimeoutMs: 60000, modelIdleTimeoutMs: 60000,
    compactionTimeoutMs: 60000, cancelGraceMs: 100, delegationTimeoutMs: 50000, modelMaxRetries: 0, retryBaseDelayMs: 100,
  }));
  process.env.EXECUTION_POLICY_FILE = policyFile;
  const deletes = [];
  let createStatus = 0;
  const runner = createServer((req, res) => {
    if (req.method === 'DELETE') {
      deletes.push(req.url);
      return res.end('{"ok":true}');
    }
    if (createStatus) return res.writeHead(createStatus).end('{"error":"conflict"}');
    setTimeout(() => res.end('{"status":"created"}'), 600);
  });
  await new Promise(resolve => runner.listen(0, '127.0.0.1', resolve));
  const records = new Map();
  const store = {
    getAllBySessionId: () => [],
    create: async ({ sessionId = `s${records.size}`, ...rest }) => { const record = { sessionId, ...rest }; records.set(sessionId, record); return record; },
    delete: async id => { records.delete(id); },
  };
  const express = (await import('express')).default;
  const { buildSessionsRouter } = await import('../src/routes/sessions.ts');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { userId: 'user-1', roles: ['user'] }; next(); });
  app._agentRegistry = { get: () => ({ id: 'main', endpoint: `http://127.0.0.1:${runner.address().port}` }) };
  app.use('/api/sessions', buildSessionsRouter(store));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const create = () => fetch(`http://127.0.0.1:${server.address().port}/api/sessions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId: 'main' }),
  });
  try {
    assert.equal((await create()).status, 502);
    assert.equal(records.size, 0);
    for (let i = 0; i < 50 && deletes.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(deletes, ['/sessions/s0']);

    createStatus = 409;
    assert.equal((await create()).status, 502);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.deepEqual(deletes, ['/sessions/s0']);
  } finally {
    delete process.env.EXECUTION_POLICY_FILE;
    await new Promise(resolve => server.close(resolve));
    runner.closeAllConnections();
    await new Promise(resolve => runner.close(resolve));
    await fs.rm(sessionRoot, { recursive: true, force: true });
  }
});

test('a trusted create that arrives after its compensating delete is refused instead of leaving an orphan', async () => {
  const runnerCalls = [];
  const runner = createServer((req, res) => { runnerCalls.push(`${req.method} ${req.url}`); res.end('{"status":"created"}'); });
  await new Promise(resolve => runner.listen(0, '127.0.0.1', resolve));
  const records = new Map();
  const deleted = new Set();
  const store = {
    wasDeleted: id => deleted.has(id),
    markDeleted: async id => { deleted.add(id); },
    getAllBySessionId: id => (records.has(id) ? [records.get(id)] : []),
    getTree: id => (records.has(id) ? [records.get(id)] : []),
    create: async ({ sessionId, ...rest }) => { const record = { sessionId, ...rest }; records.set(sessionId, record); return record; },
    delete: async id => { records.delete(id); },
  };
  const express = (await import('express')).default;
  const { buildSessionsRouter } = await import('../src/routes/sessions.ts');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { userId: 'user-1', roles: req.get('x-role') === 'service' ? ['service'] : ['user'] }; next(); });
  app._agentRegistry = { get: () => ({ id: 'main', endpoint: `http://127.0.0.1:${runner.address().port}` }) };
  app.use('/api/sessions', buildSessionsRouter(store));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/sessions`;
  const create = sessionId => fetch(base, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Role': 'service' }, body: JSON.stringify({ agentId: 'main', sessionId }),
  });
  try {
    // An end user's 404 must not block anything; only a trusted Orchestrator's compensating delete does.
    assert.equal((await fetch(`${base}/userDeleted01`, { method: 'DELETE' })).status, 404);
    assert.equal((await create('userDeleted01')).status, 201);

    assert.equal((await fetch(`${base}/lateCreate0001`, { method: 'DELETE', headers: { 'X-Role': 'service' } })).status, 404);
    const late = await create('lateCreate0001');
    assert.equal(late.status, 409);
    assert.equal((await late.json()).code, 'SESSION_DELETED');
    assert.equal(records.has('lateCreate0001'), false);
    assert.deepEqual(runnerCalls, ['POST /sessions']);
  } finally {
    await new Promise(resolve => server.close(resolve));
    runner.closeAllConnections();
    await new Promise(resolve => runner.close(resolve));
  }
});

test('insight analysis authenticates to the Runner and always removes its temporary session', async () => {
  const { A2A_SHARED_SECRET } = await import('../src/config.ts');
  const { InsightAnalyzer } = await import('../src/services/insight-analyzer.ts');
  const calls = [];
  let createStatus = 200;
  const runner = createServer((req, res) => {
    calls.push(`${req.method} ${req.url.split('/').pop()}`);
    if (req.headers['x-a2a-secret'] !== A2A_SHARED_SECRET) return res.writeHead(401).end('{"error":"unauthorized"}');
    if (req.url.endsWith('/messages')) return res.end(JSON.stringify([{ role: 'user', content: 'summarise the report' }]));
    if (req.method === 'POST' && req.url === '/sessions') return res.writeHead(createStatus).end('{}');
    if (req.url.endsWith('/prompt')) return res.end(JSON.stringify({ result: '{"title":"Report summary"}' }));
    res.end('{"ok":true}');
  });
  await new Promise(resolve => runner.listen(0, '127.0.0.1', resolve));
  const record = { sessionId: 'insightSource1', agentId: 'main', userId: 'u1', agentEndpoint: `http://127.0.0.1:${runner.address().port}` };
  try {
    const { result, isPartial } = await new InsightAnalyzer().analyze([record], 'u1', record);
    assert.equal(result.title, 'Report summary');
    assert.equal(isPartial, false);
    assert.equal(calls.at(-1).startsWith('DELETE insight-tmp-'), true);

    // A failed create may still finish on the Runner, so the temporary session is deleted as well.
    calls.length = 0;
    createStatus = 500;
    await assert.rejects(new InsightAnalyzer().analyze([record], 'u1', record), /Failed to create temp session: 500/);
    assert.equal(calls.at(-1).startsWith('DELETE insight-tmp-'), true);
  } finally {
    runner.closeAllConnections();
    await new Promise(resolve => runner.close(resolve));
  }
});

test('direct conversation Run records end with the outcome the target reported, never a guessed one', async () => {
  const sessionRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-run-record-'));
  process.env.SESSION_ROOT ??= sessionRoot;
  const express = (await import('express')).default;
  const { SessionStore } = await import('../src/session/session-store.ts');
  const { buildMessagesRouter } = await import('../src/routes/messages.ts');
  const { buildSessionsRouter } = await import('../src/routes/sessions.ts');
  const { readNodePolicy } = await import('../src/orchestrator/execution-policy.ts');
  const policy = readNodePolicy();
  const runner = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.url.endsWith('/abort')) return res.end('{"stopped":false}');
      const { runId } = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ type: 'session_start', sessionId: 'directRun0001', runId, policy })}\n\n`);
      if (runId.startsWith('done')) res.write('data: {"type":"done"}\n\n');
      if (runId.startsWith('failed')) res.write('data: {"type":"error","code":"MODEL_ERROR","message":"model refused"}\n\n');
      res.end();
    });
  });
  await new Promise(resolve => runner.listen(0, '127.0.0.1', resolve));
  const record = { sessionId: 'directRun0001', agentId: 'main', mode: 'direct', userId: 'u1', agentEndpoint: `http://127.0.0.1:${runner.address().port}` };
  const store = new SessionStore();
  store.get = () => record;
  store.getByAgent = () => record;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { userId: 'u1', roles: ['user'] }; next(); });
  app.use('/api/messages', buildMessagesRouter(store, {}));
  app.use('/api/sessions', buildSessionsRouter(store));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (route, body) => fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    await (await post('/api/messages/send', { sessionId: 'directRun0001', message: 'hi', runId: 'doneStream01' })).text();
    await (await post('/api/messages/send', { sessionId: 'directRun0001', message: 'hi', runId: 'failedStream1' })).text();
    await (await post('/api/messages/send', { sessionId: 'directRun0001', message: 'hi', runId: 'cutStream001' })).text();
    assert.equal((await post('/api/sessions/directRun0001/messages', { content: 'hi', runId: 'doneSync0001' })).status, 200);
    assert.equal((await post('/api/sessions/directRun0001/messages', { content: 'hi', runId: 'failedSync01' })).status, 502);

    const status = async runId => { const run = await store.readRun('directRun0001', runId); return [run.status, run.errorCode]; };
    assert.deepEqual(await status('doneStream01'), ['done', undefined]);
    assert.deepEqual(await status('failedStream1'), ['error', 'MODEL_ERROR']);
    assert.deepEqual(await status('doneSync0001'), ['done', undefined]);
    assert.deepEqual(await status('failedSync01'), ['error', 'MODEL_ERROR']);
    // The stream broke and the stop was not confirmed: only the Runner knows the outcome.
    assert.deepEqual(await status('cutStream001'), ['running', undefined]);
  } finally {
    await new Promise(resolve => server.close(resolve));
    runner.closeAllConnections();
    await new Promise(resolve => runner.close(resolve));
    // SESSION_ROOT is fixed when config is first imported, possibly by an earlier test.
    const { SESSION_ROOT } = await import('../src/config.ts');
    for (const dir of new Set([sessionRoot, SESSION_ROOT])) {
      if (path.resolve(dir).startsWith(path.resolve(os.tmpdir()))) await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

test('run records nothing will finish any more are settled from the target, never guessed', async () => {
  const sessionRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-run-reconcile-'));
  process.env.SESSION_ROOT ??= sessionRoot;
  const express = (await import('express')).default;
  const { SessionStore } = await import('../src/session/session-store.ts');
  const { buildSessionsRouter, reconcileRuns } = await import('../src/routes/sessions.ts');
  const runnerStates = { directDone: 'succeeded', directTimeout: 'timed_out', directLive: 'succeeded', liveTimeout: 'timed_out', liveRunning: 'running' };
  const asked = [];
  const runner = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const runId = url.pathname.split('/').pop();
    asked.push(runId);
    if (runId === 'directDown') { res.statusCode = 503; return res.end('{}'); }
    if (!runnerStates[runId]) { res.statusCode = 404; return res.end('{"error":"Run not found"}'); }
    res.end(JSON.stringify({ runId, status: runnerStates[runId] }));
  });
  await new Promise(resolve => runner.listen(0, '127.0.0.1', resolve));
  const store = new SessionStore();
  await store.init();
  await store.create({ sessionId: 'reconcile0001', userId: 'u1', agentId: 'main', agentEndpoint: `http://127.0.0.1:${runner.address().port}` });
  const now = Date.now();
  const runs = {
    delegOld: { callId: 'delegOld', startedAt: now - 60_000, deadlineAt: now + 600_000 },
    delegLive: { callId: 'delegLive', startedAt: now + 1, deadlineAt: now + 600_000 },
    directDone: { agentId: 'main', deadlineAt: 1 },
    directTimeout: { agentId: 'main', deadlineAt: 1 },
    directLost: { agentId: 'main', deadlineAt: 1 },
    directDown: { agentId: 'main', deadlineAt: 1 },
    directLive: { agentId: 'main', deadlineAt: now + 600_000 },
  };
  for (const [runId, record] of Object.entries(runs)) await store.recordRun('reconcile0001', runId, { ...record, status: 'running' });
  // A legacy cross-host Session without an A2A binding has nothing left to ask and is settled as interrupted.
  await store.create({ sessionId: 'reconcile0002', userId: 'u1', agentId: 'workerAlias' });
  await store.recordRun('reconcile0002', 'remoteLost', { agentId: 'workerAlias', deadlineAt: 1, status: 'running' });
  const app = express();
  app.use((req, _res, next) => { req.auth = { userId: 'u1', roles: ['user'] }; next(); });
  app.use('/api/sessions', buildSessionsRouter(store));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    assert.equal(await reconcileRuns(store, now), 5);
    const outcome = async runId => { const run = await store.readRun('reconcile0001', runId); return [run.status, run.errorCode]; };
    const lost = await store.readRun('reconcile0002', 'remoteLost');
    assert.deepEqual([lost.status, lost.errorCode], ['error', 'INTERRUPTED']);
    assert.equal(asked.includes('remoteLost'), false);
    assert.deepEqual(await outcome('delegOld'), ['error', 'INTERRUPTED']);
    assert.deepEqual(await outcome('delegLive'), ['running', undefined], 'a delegation of this process finishes itself');
    assert.deepEqual(await outcome('directDone'), ['done', undefined]);
    assert.deepEqual(await outcome('directTimeout'), ['error', 'TIMEOUT']);
    assert.deepEqual(await outcome('directLost'), ['error', 'INTERRUPTED']);
    assert.deepEqual(await outcome('directDown'), ['running', undefined], 'an unreachable target is asked again next pass');
    assert.equal(asked.includes('directLive'), false, 'a run within its deadline is not polled');

    // A status query that learns the outcome from the Runner records it, and always answers in the stored
    // record's vocabulary (done/error), so clients never have to know Runner status names.
    const query = async runId => (await fetch(`http://127.0.0.1:${server.address().port}/api/sessions/reconcile0001/runs/${runId}`)).json();
    assert.equal((await query('directLive')).status, 'done');
    assert.deepEqual(await outcome('directLive'), ['done', undefined]);
    assert.equal((await query('directLive')).status, 'done', 'the stored record answers the same way');
    await store.recordRun('reconcile0001', 'liveTimeout', { agentId: 'main', deadlineAt: now + 600_000, status: 'running' });
    const timedOut = await query('liveTimeout');
    assert.deepEqual([timedOut.status, timedOut.errorCode], ['error', 'TIMEOUT']);
    await store.recordRun('reconcile0001', 'liveRunning', { agentId: 'main', deadlineAt: now + 600_000, status: 'running' });
    assert.equal((await query('liveRunning')).status, 'running');
  } finally {
    await new Promise(resolve => server.close(resolve));
    runner.closeAllConnections();
    await new Promise(resolve => runner.close(resolve));
    const { SESSION_ROOT } = await import('../src/config.ts');
    for (const dir of new Set([sessionRoot, SESSION_ROOT])) {
      if (path.resolve(dir).startsWith(path.resolve(os.tmpdir()))) await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

test('idle cross-host children are removed only when their source node confirms the parent is gone', async () => {
  const sessionRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-orphan-purge-'));
  process.env.SESSION_ROOT ??= sessionRoot;
  const { SessionStore } = await import('../src/session/session-store.ts');
  const { purgeOrphanedDelegations, retryPendingDeletions } = await import('../src/routes/sessions.ts');
  const { ORCHESTRATOR_INSTANCE_ID } = await import('../src/orchestrator/session-liveness.ts');
  const deleted = [];
  let runnerHealthy = true;
  const runner = createServer((req, res) => {
    if (req.method === 'DELETE') deleted.push(req.url);
    res.statusCode = runnerHealthy ? 200 : 503;
    res.end('{}');
  });
  await new Promise(resolve => runner.listen(0, '127.0.0.1', resolve));
  // Source node: knows which parents still exist; one answer comes from "this" process (a loop-back).
  const liveParents = new Set(['aliveParent01']);
  const probes = [];
  const source = createServer((req, res) => {
    const match = req.url.match(/^\/a2a\/sessions\/([^/]+)\/liveness$/);
    probes.push(match?.[1]);
    const instanceId = match?.[1] === 'loopParent001' ? ORCHESTRATOR_INSTANCE_ID : 'source-node';
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ instanceId, exists: liveParents.has(match?.[1]) }));
  });
  await new Promise(resolve => source.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${source.address().port}`;
  const agentEndpoint = `http://127.0.0.1:${runner.address().port}`;
  const store = new SessionStore();
  await store.init();
  const delegated = (sessionId, parentSessionId, originOrchestrator = origin) => store.create({
    sessionId, userId: 'u1', agentId: 'worker', mode: 'delegated', parentSessionId, parentAgentId: 'main', agentEndpoint,
    ...(originOrchestrator ? { originOrchestrator } : {}),
  });
  try {
    await store.create({ sessionId: 'localParent01', userId: 'u1', agentId: 'main' });
    await delegated('localChild001', 'localParent01');
    await delegated('remoteIdle001', 'goneParent001');
    await delegated('remoteBusy001', 'goneParent002');
    await delegated('remoteDown001', 'goneParent003');
    await delegated('remoteLive001', 'aliveParent01');
    await delegated('remoteLoop001', 'loopParent001');
    await delegated('remoteLost001', 'lostParent001', 'http://127.0.0.1:1');
    await delegated('legacyChild01', 'oldParent0001', null);
    const idle = ['localChild001', 'remoteIdle001', 'remoteBusy001', 'remoteDown001', 'remoteLive001', 'remoteLoop001', 'remoteLost001', 'legacyChild01'];
    for (const id of idle) store.getByAgent(id, 'worker').lastActivityAt = 0;
    await store.recordRun('remoteIdle001', 'run-1', { status: 'done' });
    // A delegation that reuses the child counts as activity.
    await store.touch('remoteBusy001', 'worker');

    runnerHealthy = false;
    assert.equal(await purgeOrphanedDelegations(store, undefined), 0);
    assert.ok(store.get('remoteIdle001'), 'a Runner that cannot confirm keeps the record for the next purge');
    assert.equal(store.get('remoteIdle001').status, 'deleting');
    assert.ok(!probes.includes('localParent01') && !probes.includes('goneParent002'), 'local and active children are never probed');

    runnerHealthy = true;
    deleted.length = 0;
    // Accepted deletions are finished by the retry loop once its backoff has elapsed, not re-selected by the purge.
    assert.equal(await purgeOrphanedDelegations(store, undefined), 0);
    assert.equal(await retryPendingDeletions(store, undefined), 0, 'the backoff is respected');
    assert.equal(await retryPendingDeletions(store, undefined, Date.now() + 6 * 60_000), 2);
    assert.deepEqual(deleted.sort(), ['/sessions/remoteDown001', '/sessions/remoteIdle001']);
    assert.equal(store.get('remoteIdle001'), undefined);
    assert.equal(store.get('remoteDown001'), undefined);
    await assert.rejects(store.readRun('remoteIdle001', 'run-1'), { code: 'ENOENT' });
    assert.ok(store.get('remoteBusy001'));
    assert.ok(store.get('localChild001'), 'a child of a local parent follows its parent, never the idle purge');
    assert.ok(store.get('remoteLive001'), 'the source still has the parent');
    assert.ok(store.get('remoteLoop001'), 'an answer from this same process is not trusted');
    assert.ok(store.get('remoteLost001'), 'an unreachable source cannot confirm');
    assert.ok(store.get('legacyChild01'), 'a child without a known source is kept');
    for (const id of ['remoteLive001', 'remoteLoop001', 'remoteLost001', 'legacyChild01']) {
      assert.equal(store.get(id).status, 'active');
    }

    // Once the source deletes the parent, the next pass removes the child.
    liveParents.clear();
    assert.equal(await purgeOrphanedDelegations(store, undefined), 1);
    assert.equal(store.get('remoteLive001'), undefined);
  } finally {
    runner.closeAllConnections();
    await new Promise(resolve => runner.close(resolve));
    source.closeAllConnections();
    await new Promise(resolve => source.close(resolve));
    const { SESSION_ROOT } = await import('../src/config.ts');
    for (const dir of new Set([sessionRoot, SESSION_ROOT])) {
      if (path.resolve(dir).startsWith(path.resolve(os.tmpdir()))) await fs.rm(dir, { recursive: true, force: true });
    }
  }
});
