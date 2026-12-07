import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';

test('Web remote direct Sessions use A2A across a gateway, persist/replay Runs, and delete remote contexts', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-bot-direct-e2e-'));
  process.env.SESSION_ROOT = path.join(root, 'owner');
  process.env.SESSIONS_DIR = path.join(root, 'runner');
  process.env.RUNNER_LOGS_DIR = path.join(root, 'logs');
  process.env.LOGS_DIR = path.join(root, 'owner-logs');
  process.env.A2A_SHARED_SECRET = 'direct-session-test-secret-not-for-deployment';
  process.env.AGENT_ID = 'remote-agent';
  process.env.ORCHESTRATOR_BASE_URL = 'https://owner.example';
  const express = (await import('express')).default;
  const { buildRunnerA2ARouter, buildRunnerA2ACardJson } = await import('../container/runner/src/a2a/server.ts');
  const { PersistentTaskStore } = await import('../container/runner/src/a2a/task-store.ts');
  const { buildA2ARouter } = await import('../src/routes/a2a.ts');
  const { buildSessionsRouter, removeSessionTree } = await import('../src/routes/sessions.ts');
  const { buildMessagesRouter } = await import('../src/routes/messages.ts');
  const { SessionStore } = await import('../src/session/session-store.ts');
  const { directA2AClient, sessionManagement, resolveSessionBinding, sessionGrant, managedOwnerId, SESSION_EXTENSION } = await import('../src/a2a/session-client.ts');
  const { readNodePolicy } = await import('../src/orchestrator/execution-policy.ts');
  const { FileService } = await import('../src/files/file-service.ts');
  const files = new FileService();
  const selected = await files.saveFile({ uploadedBy: 'alice', originalName: 'direct-input.txt', buffer: Buffer.from('shared direct input') });
  const servers = [];
  t.after(async () => {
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
  const runtimeSessions = new Map();
  const fixtureCard = { title: 'Worker report', lines: ['  Original output  '], link: { label: 'Open', url: 'https://example.invalid/report' },
    review: { fields: [{ label: 'Period', value: '2026-11' }] } };
  const promptCounts = new Map();
  const heldPrompts = new Map();
  const promptWaiters = new Map();
  const abortCalls = [];
  let delegationGateway;
  let delegationAttempt;
  let releaseSlow;
  let slowStarted;
  const started = new Promise(resolve => { slowStarted = resolve; });
  const runnerApp = express();
  runnerApp.use(express.json());
  runnerApp.post('/sessions', (req, res) => {
    runtimeSessions.set(req.body.sessionId, req.body);
    res.json({ status: 'created', sessionId: req.body.sessionId });
  });
  runnerApp.get('/sessions/:id', (req, res) => {
    const entry = runtimeSessions.get(req.params.id);
    if (!entry) return res.status(404).json({ error: 'Session not found' });
    res.json(entry);
  });
  runnerApp.get('/sessions/:id/runtime', (req, res) => {
    if (!runtimeSessions.has(req.params.id)) return res.sendStatus(404);
    res.json({ version: 1, observedAt: Date.now(), availability: 'available', state: 'idle', loaded: true, activeRun: null,
      model: { id: 'remote-actual', name: 'Remote', provider: 'test' }, thinkingLevel: 'off',
      capabilities: { resolved: true, tools: [{ name: 'read', description: 'Remote read', parameters: { type: 'object' } }] },
      queues: { supported: true, scope: 'user', steering: [], followUp: [] } });
  });
  runnerApp.delete('/sessions/:id', (req, res) => {
    runtimeSessions.delete(req.params.id);
    res.json({ ok: true });
  });
  runnerApp.post('/sessions/:id/abort', (req, res) => {
    abortCalls.push({ sessionId: req.params.id, ...req.body });
    const finish = heldPrompts.get(`${req.params.id}:${req.body.runId}`);
    finish?.();
    res.json({ stopped: Boolean(finish) });
  });
  runnerApp.post('/sessions/:id/prompt/stream', async (req, res) => {
    if (req.body.message === 'hello') {
      assert.equal(runtimeSessions.get(req.params.id).storageBinding.storageUserId, 'alice');
      assert.equal(req.body.verifiedAccount, 'alice-login');
      assert.deepEqual(req.body.attachments[0].fileRef, selected.fileRef);
      assert.equal(await fs.readFile(req.body.attachments[0].containerPath, 'utf8'), 'shared direct input');
    }
    if (req.body.message === 'no-account') assert.equal(req.body.verifiedAccount, undefined);
    promptCounts.set(req.body.message, (promptCounts.get(req.body.message) ?? 0) + 1);
    res.setHeader('Content-Type', 'text/event-stream');
    res.write(`data: ${JSON.stringify({ type: 'session_start', runId: req.body.runId, policy: readNodePolicy() })}\n\n`);
    if (req.body.message === 'hello') {
      res.write(`data: ${JSON.stringify({ type: 'tool_end', toolName: 'report', toolCallId: 'report-1',
        result: 'done', presentations: [fixtureCard] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ type: 'text_delta', delta: `reply:${req.body.message}` })}\n\n`);
    if (req.body.message === 'delegate') {
      const response = await fetch(`${delegationGateway}/a2a/delegations/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Delegation-Capability': req.get('x-delegation-capability') ?? '' },
        body: JSON.stringify({
          fromAgentId: 'remote-agent', fromSessionId: req.params.id, toAgentId: 'worker',
          prompt: 'delegated work', runId: 'child-run', parentRunId: req.body.runId,
        }),
      });
      delegationAttempt = { status: response.status, output: await response.text() };
    }
    const finish = () => {
      heldPrompts.delete(`${req.params.id}:${req.body.runId}`);
      if (!res.destroyed) {
        res.write(`data: ${JSON.stringify({ type: 'done', usage: { inputTokens: 7, outputTokens: 4 },
          ...(req.body.message === 'voice-pause' ? { paused: true } : {}) })}\n\n`);
        res.end();
      }
    };
    if (req.body.message === 'slow' || req.body.message.startsWith('hold-')) {
      heldPrompts.set(`${req.params.id}:${req.body.runId}`, finish);
      if (req.body.message === 'slow') { releaseSlow = finish; slowStarted(); }
      promptWaiters.get(req.body.message)?.();
    }
    else finish();
  });
  const runnerUrl = await listen(runnerApp);
  let taskStore = new PersistentTaskStore(path.join(root, 'tasks'));
  await taskStore.ready;
  let runner = buildRunnerA2ARouter(taskStore, runnerUrl, 'remote-agent');
  let pendingRunnerDeletion = false;
  runnerApp.get('/.well-known/agent-card.json', (_req, res) => res.json(buildRunnerA2ACardJson(runnerUrl, 'remote-agent')));
  runnerApp.use('/a2a', (req, res, next) => {
    if (pendingRunnerDeletion && req.method === 'DELETE') return res.status(202).json({ status: 'deleting' });
    runner(req, res, next);
  });

  const targetRegistry = {
    getA2A: id => id === 'remote-agent' ? { id, endpoint: runnerUrl } : undefined,
    get: id => id === 'remote-agent' ? { id, endpoint: runnerUrl } : undefined,
    listA2A: () => [{ id: 'remote-agent', endpoint: runnerUrl }],
  };
  const targetApp = express();
  targetApp.use(express.json());
  let pendingDeletion = false;
  targetApp.use((req, res, next) => {
    if (pendingDeletion && req.method === 'DELETE') return res.status(202).json({ status: 'deleting' });
    next();
  });
  targetApp.use('/a2a', buildA2ARouter({}, targetRegistry));
  // No legacy remote Session or message API exists: any accidental fallback fails.
  const targetUrl = await listen(targetApp);
  const cardUrl = `${targetUrl}/a2a/agents/remote-agent/.well-known/agent-card.json`;
  const ownerRegistry = {
    get: id => id === 'remote-alias'
      ? { id, name: 'Remote alias', a2a: { cardUrl } } : undefined,
  };
  let store = new SessionStore();
  await store.init();
  const ownerApp = express();
  ownerApp.use(express.json());
  ownerApp.use((req, _res, next) => { const userId = req.get('x-test-user') ?? 'alice'; req.auth = { userId, username: req.get('x-no-account') ? undefined : `${userId}-login`, roles: ['user'] }; next(); });
  ownerApp._agentRegistry = ownerRegistry;
  ownerApp.use('/api/sessions', (req, res, next) => buildSessionsRouter(store)(req, res, next));
  ownerApp.use('/api/messages', (req, res, next) => buildMessagesRouter(store, files)(req, res, next));
  const ownerUrl = await listen(ownerApp);
  const request = (url, body, extra = {}) => fetch(`${ownerUrl}${url}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...extra },
    body: JSON.stringify(body),
  });
  const create = await request('/api/sessions', { agentId: 'remote-alias' });
  assert.equal(create.status, 201, await create.clone().text());
  const session = await create.json();
  assert.equal(session.status, 'active');
  assert.equal(session.a2a.managementUrl, `${targetUrl}/a2a/agents/remote-agent/session/v1`);
  assert.equal(runtimeSessions.size, 1);
  assert.equal(session.a2a.observationVersion, 1);
  const observed = await fetch(`${ownerUrl}/api/sessions/${session.sessionId}/runtime?agentId=remote-alias`);
  assert.equal(observed.status, 200); const runtime = await observed.json();
  assert.equal(runtime.state, 'idle'); assert.equal(runtime.model.id, 'remote-actual'); assert.equal(runtime.capabilities.tools[0].name, 'read');
  assert.equal(promptCounts.size, 0, 'A2A runtime view must not prompt');
  assert.equal((await fetch(`${ownerUrl}/api/sessions/${session.sessionId}/runtime?agentId=remote-alias`, { headers: { 'x-test-user': 'bob' } })).status, 404);
  const staleBinding = { ...store.get(session.sessionId), a2a: { ...session.a2a } }; delete staleBinding.a2a.observationVersion;
  const { observeOwnedSession } = await import('../src/workspace/session-observation.ts');
  const legacyObservation = await observeOwnedSession(store, staleBinding);
  assert.equal(legacyObservation.availability, 'unsupported'); assert.equal(legacyObservation.state, 'idle'); assert.equal(legacyObservation.capabilities.resolved, false);
  const payload = { sessionId: session.sessionId, message: 'hello', runId: 'stable-run', fileRefs: [selected.fileRef] };
  const first = await request('/api/messages/send', payload);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-a2a-session'), '1');
  const output = await first.text();
  assert.match(output, /reply:hello/);
  assert.deepEqual(output.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
    .find(event => event.toolName === 'report')?.presentations, [fixtureCard]);
  assert.match(output, /"type":"done"/);
  const recorded = await store.readRun(session.sessionId, 'stable-run');
  assert.ok(recorded.taskId);
  assert.equal(recorded.status, 'done');
  assert.equal(store.get(session.sessionId).turnCount, 1);
  assert.equal(store.get(session.sessionId).tokenUsage.inputTokens, 7);
  assert.equal(promptCounts.get('hello'), 1);
  assert.equal((await request('/api/messages/send', payload, { 'x-test-user': 'bob' })).status, 404);
  const conflict = await request('/api/messages/send', { ...payload, message: 'changed' });
  assert.match(await conflict.text(), /RUN_CONFLICT/);
  assert.equal(promptCounts.has('changed'), false);

  // Restart both persistence owners: the same Run must replay, never prompt the model again.
  store = new SessionStore();
  await store.init();
  taskStore = new PersistentTaskStore(path.join(root, 'tasks'));
  await taskStore.ready;
  runner = buildRunnerA2ARouter(taskStore, runnerUrl, 'remote-agent');
  const replay = await request('/api/messages/send', payload);
  assert.match(await replay.text(), /reply:hello/);
  assert.equal(store.get(session.sessionId).turnCount, 1, 'Run replay must not increment usage');
  assert.equal(promptCounts.get('hello'), 1);
  const history = await (await fetch(`${ownerUrl}/api/sessions/${session.sessionId}/messages`)).json();
  assert.deepEqual(history.map(entry => entry.content), ['hello', 'done', 'reply:hello']);
  assert.deepEqual(history.find(entry => entry.role === 'toolResult')?.blocks.find(block => block.type === 'toolPresentation')?.card, fixtureCard);
  await directA2AClient(store).send(store.get(session.sessionId), 'legacy', 'legacy-run', Date.now() + 5000, readNodePolicy(), () => {});
  const legacyReplay = await request('/api/messages/send', { sessionId: session.sessionId, message: 'legacy', runId: 'legacy-run' });
  assert.match(await legacyReplay.text(), /reply:legacy/);
  assert.equal(promptCounts.get('legacy'), 1);
  const noAccount = await request('/api/messages/send', { sessionId: session.sessionId, message: 'no-account', runId: 'no-account-run' }, { 'x-no-account': '1' });
  assert.match(await noAccount.text(), /reply:no-account/);
  const resume = await request('/api/messages/send', payload, { 'Last-Event-ID': String(recorded.events.length - 2) });
  const resumedText = await resume.text();
  assert.doesNotMatch(resumedText, /reply:hello/);
  assert.match(resumedText, /"type":"done"/);
  assert.equal((await request('/api/messages/send', payload, { 'Last-Event-ID': '9007199254740992' })).status, 400);

  const { runVoiceAgent } = await import('../src/voice/voice-agent-run.ts');
  const voiceBinding = { userId: 'alice', sessionId: session.sessionId, agentId: 'remote-alias' };
  const voiceResult = await runVoiceAgent(store, voiceBinding, 'voice-task');
  assert.equal(voiceResult.text, 'reply:voice-task');
  assert.equal(promptCounts.get('voice-task'), 1);
  assert.equal((await store.readRun(session.sessionId, voiceResult.runId)).status, 'done');
  await assert.rejects(runVoiceAgent(store, { ...voiceBinding, userId: 'bob' }, 'voice-denied'), /對話不存在/);
  assert.equal(promptCounts.has('voice-denied'), false);
  const pausedVoice = await runVoiceAgent(store, voiceBinding, 'voice-pause');
  assert.equal(pausedVoice.paused, true);
  assert.equal(pausedVoice.text, 'reply:voice-pause');
  const continuedVoice = await runVoiceAgent(store, voiceBinding, 'voice-continue');
  assert.equal(continuedVoice.text, 'reply:voice-continue');
  assert.notEqual(continuedVoice.runId, pausedVoice.runId);
  assert.equal(promptCounts.get('voice-continue'), 1);
  assert.equal(store.get(session.sessionId).a2a.contextId, session.a2a.contextId);

  // Browser transport disconnect is not a user cancellation.
  const controller = new AbortController();
  const pending = fetch(`${ownerUrl}/api/messages/send`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, message: 'slow', runId: 'slow-run' }), signal: controller.signal,
  });
  await started;
  const slowResponse = await pending;
  controller.abort();
  await slowResponse.body?.cancel().catch(() => {});
  releaseSlow();
  const slowEvents = [];
  await directA2AClient(store).send(store.get(session.sessionId), 'slow', 'slow-run', Date.now() + 5000, readNodePolicy(), event => slowEvents.push(event), -1, { fileRefs: payload.fileRefs, userAccount: 'alice-login' });
  assert.equal(promptCounts.get('slow'), 1);
  assert.ok(slowEvents.some(event => event.type === 'done'));

  const bobSession = await (await request('/api/sessions', { agentId: 'remote-alias' }, { 'x-test-user': 'bob' })).json();
  const aliceStarted = new Promise(resolve => promptWaiters.set('hold-alice', resolve));
  const bobStarted = new Promise(resolve => promptWaiters.set('hold-bob', resolve));
  const aliceStream = await request('/api/messages/send', { ...payload, runId: 'alice-cancel-run', message: 'hold-alice' });
  const bobStream = await request('/api/messages/send', {
    sessionId: bobSession.sessionId, runId: 'bob-active-run', message: 'hold-bob',
  }, { 'x-test-user': 'bob' });
  await Promise.all([aliceStarted, bobStarted]);
  const cancelPayload = { sessionId: session.sessionId, runId: 'alice-cancel-run' };
  assert.equal((await request('/api/messages/abort', cancelPayload, { 'x-test-user': 'bob' })).status, 404);
  const cancelled = await request('/api/messages/abort', cancelPayload);
  assert.equal(cancelled.status, 200, JSON.stringify({ result: await cancelled.json(), abortCalls, heldRuns: [...heldPrompts.keys()] }));
  await aliceStream.text();
  assert.equal(heldPrompts.has(`${bobSession.sessionId}:bob-active-run`), true, 'cancelling Alice must not stop Bob on the same Agent');
  assert.equal((await store.readRun(bobSession.sessionId, 'bob-active-run')).status, 'running');
  heldPrompts.get(`${bobSession.sessionId}:bob-active-run`)();
  assert.match(await bobStream.text(), /"type":"done"/);
  assert.equal((await fetch(`${ownerUrl}/api/sessions/${bobSession.sessionId}`, {
    method: 'DELETE', headers: { 'x-test-user': 'bob' },
  })).status, 200);

  const active = store.get(session.sessionId);
  pendingDeletion = true;
  const deleted = await fetch(`${ownerUrl}/api/sessions/${session.sessionId}`, { method: 'DELETE' });
  assert.equal(deleted.status, 202, await deleted.clone().text());
  assert.equal(store.get(session.sessionId).status, 'deleting');
  store = new SessionStore();
  await store.init();
  assert.equal(store.get(session.sessionId).status, 'deleting', '202 must retain the durable binding across restart');
  pendingDeletion = false;
  assert.deepEqual(await removeSessionTree(store, undefined, session.sessionId, 'alice'), []);
  assert.equal(store.get(session.sessionId), undefined);
  assert.equal(runtimeSessions.size, 0);
  const lateCreate = await sessionManagement(active, 'create', 'PUT', '', { mode: 'direct' });
  assert.equal(lateCreate.status, 409);
  const afterDelete = await sessionManagement(active, 'read', 'GET');
  assert.equal((await afterDelete.json()).status, 'deleted');
  assert.deepEqual(await removeSessionTree(store, undefined, session.sessionId, 'alice'), []);

  // The target Gateway's hidden direct index admits one delegation and owns its child cleanup.
  const { A2AClient } = await import('../src/a2a/client.ts');
  const { InMemoryTaskStore } = await import('@a2a-js/sdk/server');
  const { AgentCard, Role } = await import('@a2a-js/sdk');
  const { ClientFactory, RestTransportFactory } = await import('@a2a-js/sdk/client');
  const workerApp = express();
  workerApp.use(express.json());
  workerApp.post('/sessions', (req, res) => {
    runtimeSessions.set(req.body.sessionId, req.body);
    res.json({ status: 'created', sessionId: req.body.sessionId });
  });
  let nestedAttempt;
  workerApp.post('/sessions/:id/prompt/stream', async (req, res) => {
    assert.equal(req.get('x-delegation-capability'), undefined, 'delegated Runner must not receive another delegation capability');
    const nested = await fetch(`${delegationGateway}/a2a/delegations/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-A2A-Secret': process.env.A2A_SHARED_SECRET },
      body: JSON.stringify({
        fromAgentId: 'worker', fromSessionId: req.params.id, toAgentId: 'remote-agent',
        prompt: 'must not run', runId: 'nested-run', parentRunId: req.body.runId,
      }),
    });
    nestedAttempt = nested.status;
    res.type('text/event-stream').end([
      { type: 'tool_end', toolName: 'report', presentations: [fixtureCard] },
      { type: 'text_delta', delta: 'child result' },
      { type: 'done' },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  workerApp.get('/sessions/:id/workspace', (_req, res) => res.json([]));
  workerApp.delete('/sessions/:id', (req, res) => { runtimeSessions.delete(req.params.id); res.json({ ok: true }); });
  const workerUrl = await listen(workerApp);
  workerApp.get('/.well-known/agent-card.json', (_req, res) => res.json(buildRunnerA2ACardJson(workerUrl, 'worker')));
  workerApp.use('/a2a', buildRunnerA2ARouter(new InMemoryTaskStore(), workerUrl, 'worker'));
  const managedRegistry = {
    get: id => id === 'worker' ? { id, endpoint: workerUrl }
      : id === 'remote-agent' ? { id, endpoint: runnerUrl, delegation: { enabled: true, allowedTargets: ['worker'] } } : undefined,
    getA2A(id) { return this.get(id); },
    listA2A() { return [this.get('remote-agent'), this.get('worker')]; },
  };
  const targetStore = new SessionStore();
  await targetStore.init();
  const managedApp = express();
  managedApp.use(express.json());
  managedApp.use('/a2a', buildA2ARouter(new A2AClient(managedRegistry, targetStore), managedRegistry, targetStore));
  delegationGateway = await listen(managedApp);
  const managedCardUrl = `${delegationGateway}/a2a/agents/remote-agent/.well-known/agent-card.json`;
  const binding = await resolveSessionBinding({ id: 'remote-alias', a2a: { cardUrl: managedCardUrl } }, 'managed-parent', AbortSignal.timeout(5000));
  const managedSession = { sessionId: binding.contextId, userId: 'alice', agentId: 'remote-alias', a2a: binding };
  const invalidCreate = await sessionManagement(managedSession, 'create', 'PUT', '', { mode: 'delegated' });
  assert.equal(invalidCreate.status, 400);
  assert.equal(targetStore.get(binding.contextId), undefined, 'invalid create must not leave a shadow index');
  assert.equal((await sessionManagement(managedSession, 'create', 'PUT', '', { mode: 'direct' })).status, 200);
  const shadow = targetStore.get(binding.contextId);
  assert.equal(shadow.executionContext, true);
  assert.equal(shadow.mode, 'direct');
  assert.equal(shadow.userId, managedOwnerId(process.env.ORCHESTRATOR_BASE_URL, 'alice'));
  assert.equal(targetStore.listByUser(shadow.userId).length, 0);
  const card = AgentCard.fromJSON(await (await fetch(managedCardUrl, { headers: { 'X-A2A-Secret': process.env.A2A_SHARED_SECRET } })).json());
  const client = await new ClientFactory({ transports: [new RestTransportFactory()], preferredTransports: ['HTTP+JSON'] }).createFromAgentCard(card);
  for await (const _event of client.sendMessageStream({
    tenant: '', metadata: {},
    message: {
      messageId: 'managed-run', contextId: binding.contextId, taskId: '', role: Role.ROLE_USER,
      parts: [{ content: { $case: 'text', value: 'delegate' }, metadata: {}, filename: '', mediaType: 'text/plain' }],
      metadata: { [SESSION_EXTENSION]: { operationId: 'managed-run', deadlineAt: Date.now() + 20000, executionPolicy: readNodePolicy() } },
      extensions: [SESSION_EXTENSION], referenceTaskIds: [],
    },
    configuration: { acceptedOutputModes: ['text/plain'], returnImmediately: false, taskPushNotificationConfig: undefined },
  }, {
    signal: AbortSignal.timeout(25000),
    serviceParameters: {
      'X-A2A-Secret': process.env.A2A_SHARED_SECRET,
      'X-Agent-Bot-Grant': sessionGrant(binding, 'alice', 'send'),
      'A2A-Extensions': SESSION_EXTENSION,
    },
  })) { /* Drain the actual SDK Task stream. */ }
  assert.equal(delegationAttempt.status, 200, delegationAttempt.output);
  assert.match(delegationAttempt.output, /child result/);
  const delegatedResult = delegationAttempt.output.split('\n')
    .filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
    .find(event => event.type === 'tool_end' && event.toolName === 'report');
  assert.deepEqual(delegatedResult?.presentations, [fixtureCard]);
  assert.equal(nestedAttempt, 403);
  assert.equal(targetStore.getTree(binding.contextId).length, 2);
  pendingRunnerDeletion = true;
  assert.equal((await sessionManagement(managedSession, 'delete', 'DELETE')).status, 202);
  assert.equal(targetStore.get(binding.contextId).status, 'deleting');
  assert.equal(targetStore.pendingDeletions().length, 0, 'target housekeeping must not bypass the pending Runner Extension deletion');
  pendingRunnerDeletion = false;
  const managedDelete = await sessionManagement(managedSession, 'delete', 'DELETE');
  assert.equal(managedDelete.status, 200, await managedDelete.clone().text());
  assert.equal(targetStore.getTree(binding.contextId).length, 0);
  assert.equal(runtimeSessions.size, 0);
  assert.equal((await sessionManagement(managedSession, 'create', 'PUT', '', { mode: 'direct' })).status, 409);
  assert.equal(targetStore.get(binding.contextId), undefined, 'late create must not resurrect the Gateway admission index');
});

test('browser reattaches an A2A stream using event IDs without replaying visible deltas', async t => {
  const { openMessageStream } = await import('../../web/src/lib/message-stream.ts');
  const original = globalThis.fetch;
  const requests = [];
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (_url, init) => {
    requests.push(new Headers(init.headers).get('Last-Event-ID'));
    return new Response(requests.length === 1
      ? 'id: 0\ndata: {"type":"text_delta","delta":"once"}\n\n'
      : 'id: 0\ndata: {"type":"text_delta","delta":"once"}\n\nid: 1\ndata: {"type":"done"}\n\n',
    { headers: { 'X-A2A-Session': '1' } });
  };
  const response = await openMessageStream('https://owner.example/send', { method: 'POST', body: '{"runId":"same"}' });
  const output = await response.text();
  assert.deepEqual(requests, [null, '0']);
  assert.equal(output.match(/once/g).length, 1);
  assert.match(output, /"type":"done"/);
});

test('browser limits uncertain A2A retries to three and never reconnects local streams', async t => {
  const { openMessageStream } = await import('../../web/src/lib/message-stream.ts');
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response('data: {"type":"error","recoverable":true}\n\n', { headers: { 'X-A2A-Session': '1' } });
  };
  await assert.rejects((await openMessageStream('https://owner.example/send', { method: 'POST' })).text(), /could not be resumed/);
  assert.equal(requests, 4, 'one initial request plus three retries');
  requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response('data: {"type":"text_delta","delta":"local"}\n\n');
  };
  assert.match(await (await openMessageStream('https://owner.example/send', { method: 'POST' })).text(), /local/);
  assert.equal(requests, 1);
});
