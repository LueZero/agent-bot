import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';

test('one Orchestrator chats through a standalone Runner Card, replays Runs and authorizes managed delegation', async t => {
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
  const { directA2AClient, sessionManagement } = await import('../src/a2a/session-client.ts');
  const { verifyDelegationCapability } = await import('../src/orchestrator/delegation-capability.ts');
  const { startPromptExecution } = await import('../container/runner/src/services/prompt-execution.service.ts');
  const { makeDelegateAgentTool } = await import('../container/runner/src/tools/delegate.ts');
  const { makeListAgentsTool } = await import('../container/runner/src/tools/list-agents.ts');
  const { readNodePolicy } = await import('../src/orchestrator/execution-policy.ts');
  const { FileService } = await import('../src/files/file-service.ts');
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
  const { DOWNLOAD_PATH, externalDownloadRouter } = await import('../src/files/external-download.ts');
  const publisher = express();
  const publisherUrl = await listen(publisher);
  const files = new FileService();
  publisher.use(DOWNLOAD_PATH, externalDownloadRouter(files.downloads));
  const { buildFilesRouter } = await import('../src/routes/files.ts');
  const { authMiddleware } = await import('../src/middleware/auth.ts');
  publisher.use('/api/files', express.json(), authMiddleware, buildFilesRouter(files));
  const runnerConfig = await import('../container/runner/src/config.ts');
  const oldCallback = runnerConfig.ORCHESTRATOR_URL;
  runnerConfig.setOrchestratorUrl(publisherUrl);
  t.after(() => runnerConfig.setOrchestratorUrl(oldCallback));
  const { getAttachmentDownloadUrl } = await import('../container/runner/src/input-attachments.ts');
  const selected = await files.saveFile({ uploadedBy: 'alice', originalName: 'direct-input.txt', buffer: Buffer.from('shared direct input') });
  const runtimeSessions = new Map();
  const fixtureCard = { title: 'Worker report', lines: ['  Original output  '], link: { label: 'Open', url: 'https://example.invalid/report' },
    review: { fields: [{ label: 'Period', value: '2026-11' }] } };
  const promptCounts = new Map();
  const heldPrompts = new Map();
  const promptWaiters = new Map();
  const abortCalls = [];
  let managedGrant;
  let delegationAttempt;
  let directory;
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
  runnerApp.post('/sessions/:id/prompt/stream', async (req, res, next) => {
    if ([...heldPrompts.keys()].some(key => key.startsWith(`${req.params.id}:`)))
      return res.status(409).json({ code: 'SESSION_BUSY', error: 'Session is busy' });
    if (req.body.message === 'hello') {
      try {
        assert.equal(req.get('x-delegation-capability'), undefined, 'managed Sessions without catalog opt-in get no capability');
        assert.equal(runtimeSessions.get(req.params.id).storageBinding.storageUserId, 'alice');
        assert.equal(req.body.verifiedAccount, 'alice-login');
        const { toolGrant, ...ref } = req.body.attachments[0].fileRef;
        assert.deepEqual(ref, selected.fileRef);
        assert.equal(typeof toolGrant, 'string');
        const link = new URL(await getAttachmentDownloadUrl(req.body.attachments, selected.fileId));
        assert.equal(link.origin, process.env.ORCHESTRATOR_BASE_URL);
        assert.equal(link.pathname, DOWNLOAD_PATH);
        assert.equal(await (await fetch(publisherUrl + link.pathname + link.search)).text(), 'shared direct input');
        assert.equal(await fs.readFile(req.body.attachments[0].containerPath, 'utf8'), 'shared direct input');
      } catch (error) { return next(error); }
    }
    if (req.body.message === 'no-account') assert.equal(req.body.verifiedAccount, undefined);
    promptCounts.set(req.body.message, (promptCounts.get(req.body.message) ?? 0) + 1);
    res.setHeader('Content-Type', 'text/event-stream');
    res.write(`data: ${JSON.stringify({ type: 'session_start', runId: req.body.runId, policy: readNodePolicy() })}\n\n`);
    if (req.body.message === 'hello') {
      res.write(`data: ${JSON.stringify({ type: 'tool_end', toolName: 'report', toolCallId: 'report-1',
        result: [{ type: 'text', text: 'report\ncomplete' }], presentations: [fixtureCard] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ type: 'text_delta', delta: `reply:${req.body.message}` })}\n\n`);
    if (req.body.message === 'delegate') {
      managedGrant = req.get('x-delegation-capability');
      try {
        const claims = verifyDelegationCapability(managedGrant);
        assert.equal(claims.sessionId, req.params.id);
        assert.equal(claims.agentId, 'remote-alias');
        assert.equal(claims.userId, 'alice');
        assert.equal(claims.userAccount, 'alice-login');
        assert.equal(claims.runId, req.body.runId);
        assert.equal(claims.deadlineAt, req.body.deadlineAt);
        assert.equal(req.get('x-forwarded-user'), runtimeSessions.get(req.params.id).userId);
        assert.match(req.get('x-forwarded-user'), /^a2a-/);
        const grantHeaders = { 'Content-Type': 'application/json', 'X-Delegation-Capability': managedGrant };
        const alias = catalog.get(claims.agentId);
        for (const change of [{ delegation: { enabled: false } }, { a2a: { ...alias.a2a, auth: 'none' } },
          { a2a: { cardUrl: cardUrl + '?replacement' } }]) {
          catalog.set(claims.agentId, { ...alias, ...change });
          try { assert.equal((await fetch(`${publisherUrl}/a2a/agents`, { headers: grantHeaders })).status, 403); }
          finally { catalog.set(claims.agentId, alias); }
        }
        for (const [override, expected] of [
          [{ fromAgentId: 'remote-alias' }, 'CAPABILITY_INVALID'], [{ fromSessionId: 'unrelated' }, 'CAPABILITY_INVALID'],
          [{ parentRunId: 'different' }, 'CAPABILITY_INVALID'], [{ parentAgentId: 'different' }, 'CAPABILITY_INVALID'],
          [{ toAgentId: 'unlisted' }, 'TARGET_NOT_ALLOWED'],
        ]) {
          const denied = await fetch(`${publisherUrl}/a2a/delegations/stream`, { method: 'POST', headers: grantHeaders,
            body: JSON.stringify({ fromAgentId: 'remote-agent', fromSessionId: req.params.id, toAgentId: 'worker',
              prompt: 'not dispatched', runId: 'refused', parentRunId: req.body.runId, ...override }) });
          assert.equal(denied.status, 403);
          assert.equal((await denied.json()).code, expected);
        }
        const execution = await startPromptExecution(req.params.id, req.body);
        try {
          directory = await makeListAgentsTool(req.params.id, () => managedGrant).execute('discover', {});
          delegationAttempt = await makeDelegateAgentTool(req.params.id, () => managedGrant).execute('delegate', {
            toAgentId: 'worker', prompt: 'delegated work', filePaths: [selected.relativePath],
          });
        } finally { await execution.finish(); }
      } catch (error) {
        // The streaming response is already open; surface fixture failures instead of hanging the test.
        res.end(`data: ${JSON.stringify({ type: 'error', message: String(error) })}\n\n`);
        return;
      }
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

  const cardUrl = `${runnerUrl}/.well-known/agent-card.json`;
  const catalog = new Map([['remote-alias', { id: 'remote-alias', name: 'Remote alias', a2a: { cardUrl } }]]);
  const ownerRegistry = {
    get: id => catalog.get(id), getA2A: id => catalog.get(id), listA2A: () => [...catalog.values()],
  };
  let store = new SessionStore();
  await store.init();
  const ownerApp = publisher;
  ownerApp.use(express.json());
  ownerApp.use((req, _res, next) => { const userId = req.get('x-test-user') ?? 'alice'; req.auth = { userId, username: req.get('x-no-account') ? undefined : `${userId}-login`, roles: ['user'] }; next(); });
  ownerApp._agentRegistry = ownerRegistry;
  ownerApp.use('/api/sessions', (req, res, next) => buildSessionsRouter(store)(req, res, next));
  ownerApp.use('/api/messages', (req, res, next) => buildMessagesRouter(store, files)(req, res, next));
  const ownerUrl = publisherUrl;
  const request = (url, body, extra = {}) => fetch(`${ownerUrl}${url}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...extra },
    body: JSON.stringify(body),
  });
  const create = await request('/api/sessions', { agentId: 'remote-alias' });
  assert.equal(create.status, 201, await create.clone().text());
  const session = await create.json();
  assert.equal(session.status, 'active');
  assert.equal(session.a2a.managementUrl, `${runnerUrl}/a2a/session/v1`);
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
  const publicRun = await (await fetch(`${ownerUrl}/api/sessions/${session.sessionId}/runs/stable-run`)).json();
  assert.deepEqual(publicRun.fileRefs, [selected.fileRef], 'run inspection does not expose download tickets');
  const exchangeUrl = `${publisherUrl}/api/files/${selected.fileId}/tool-download`;
  const proofBody = JSON.stringify({ grant: recorded.fileRefs[0].toolGrant });
  assert.equal((await fetch(exchangeUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: proofBody })).status, 401);
  assert.equal((await fetch(exchangeUrl, { method: 'POST', headers: { 'Content-Type': 'application/json',
    'X-A2A-Secret': process.env.A2A_SHARED_SECRET, 'X-Forwarded-User': 'bob' }, body: proofBody })).status, 403);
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
  assert.deepEqual(history.map(entry => entry.content), ['hello', 'report\ncomplete', 'reply:hello']);
  const reportResult = history.find(entry => entry.role === 'toolResult');
  assert.equal(reportResult?.blocks.find(block => block.type === 'text')?.text, 'report\ncomplete');
  assert.deepEqual(reportResult?.blocks.find(block => block.type === 'toolPresentation')?.card, fixtureCard);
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
  const busy = await request('/api/messages/send', { sessionId: session.sessionId, message: 'another turn', runId: 'busy-test' });
  const busyEvents = (await busy.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  assert.equal(busyEvents.at(-1)?.code, 'SESSION_BUSY');
  assert.equal((await store.readRun(session.sessionId, 'busy-test')).errorCode, 'SESSION_BUSY');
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
  pendingRunnerDeletion = true;
  const deleted = await fetch(`${ownerUrl}/api/sessions/${session.sessionId}`, { method: 'DELETE' });
  assert.equal(deleted.status, 202, await deleted.clone().text());
  assert.equal(store.get(session.sessionId).status, 'deleting');
  store = new SessionStore();
  await store.init();
  assert.equal(store.get(session.sessionId).status, 'deleting', '202 must retain the durable binding across restart');
  pendingRunnerDeletion = false;
  assert.deepEqual(await removeSessionTree(store, undefined, session.sessionId, 'alice'), []);
  assert.equal(store.get(session.sessionId), undefined);
  assert.equal(runtimeSessions.size, 0);
  const lateCreate = await sessionManagement(active, 'create', 'PUT', '', { mode: 'direct' });
  assert.equal(lateCreate.status, 409);
  const afterDelete = await sessionManagement(active, 'read', 'GET');
  assert.equal((await afterDelete.json()).status, 'deleted');
  assert.deepEqual(await removeSessionTree(store, undefined, session.sessionId, 'alice'), []);

  // The central alias opts in to delegation. The Runner has a different identity and never owns a central index.
  const { A2AClient } = await import('../src/a2a/client.ts');
  const { InMemoryTaskStore } = await import('@a2a-js/sdk/server');
  const workerApp = express();
  workerApp.use(express.json());
  workerApp.post('/sessions', (req, res) => {
    runtimeSessions.set(req.body.sessionId, req.body);
    res.json({ status: 'created', sessionId: req.body.sessionId });
  });
  let nestedAttempt;
  workerApp.post('/sessions/:id/prompt/stream', async (req, res) => {
    assert.equal(req.get('x-delegation-capability'), undefined, 'delegated Runner must not receive another delegation capability');
    assert.equal(req.get('x-forwarded-user'), 'alice');
    assert.equal(req.body.verifiedAccount, 'alice-login');
    assert.equal(await fs.readFile(req.body.attachments[0].containerPath, 'utf8'), 'shared direct input');
    const nested = await fetch(`${ownerUrl}/a2a/delegations/stream`, {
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
      { type: 'tool_end', toolName: 'delegate_status', details: { delegateStatus: { status: 'success', artifacts: [] } } },
      { type: 'done' },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  workerApp.get('/sessions/:id/workspace', (_req, res) => res.json([]));
  workerApp.delete('/sessions/:id', (req, res) => { runtimeSessions.delete(req.params.id); res.json({ ok: true }); });
  const workerUrl = await listen(workerApp);
  workerApp.get('/.well-known/agent-card.json', (_req, res) => res.json(buildRunnerA2ACardJson(workerUrl, 'worker')));
  workerApp.use('/a2a', buildRunnerA2ARouter(new InMemoryTaskStore(), workerUrl, 'worker'));
  catalog.set('worker', { id: 'worker', name: 'Worker', endpoint: workerUrl });
  catalog.get('remote-alias').delegation = { enabled: true, allowedTargets: ['worker'], maxParallel: 1 };
  ownerApp.use('/a2a', buildA2ARouter(new A2AClient(ownerRegistry, store, files), ownerRegistry, store, files));
  const managed = await (await request('/api/sessions', { agentId: 'remote-alias' })).json();
  assert.equal(managed.a2a.delegationEnabled, true);
  const managedOutput = await (await request('/api/messages/send', { sessionId: managed.sessionId, message: 'delegate', runId: 'managed-run' })).text();
  assert.match(managedOutput, /"type":"done"/, managedOutput);
  assert.deepEqual(directory.details.agents.map(item => item.id), ['worker']);
  assert.match(delegationAttempt.content[0].text, /child result/);
  assert.deepEqual(delegationAttempt.details.presentations, [fixtureCard]);
  assert.equal(nestedAttempt, 401);
  const tree = store.getTree(managed.sessionId);
  assert.equal(tree.length, 2);
  const child = tree.find(record => record.mode === 'delegated');
  assert.equal(child.parentAgentId, 'remote-alias');
  assert.equal(child.parentSessionId, managed.sessionId);
  assert.equal(child.userId, 'alice');
  assert.equal(runtimeSessions.get(child.sessionId).parentAgentId, 'remote-alias');
  assert.equal((await fetch(`${ownerUrl}/a2a/agents`, { headers: { 'X-Delegation-Capability': managedGrant } })).status, 403,
    'a completed parent Run cannot use its former capability');
  const managedDelete = await fetch(`${ownerUrl}/api/sessions/${managed.sessionId}`, { method: 'DELETE' });
  assert.equal(managedDelete.status, 200, await managedDelete.clone().text());
  assert.equal(store.getTree(managed.sessionId).length, 0);
  assert.equal(runtimeSessions.size, 0);
  assert.equal((await sessionManagement(managed, 'create', 'PUT', '', { mode: 'direct' })).status, 409);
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
