import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';

function makeSessionStore(initial = []) {
  const records = new Map(initial.map(record => [`${record.sessionId}\0${record.agentId}`, { ...record }]));
  const deleted = new Set();
  return {
    records,
    indexLoaded: true,
    wasDeleted(sessionId) { return deleted.has(sessionId); },
    async markDeleted(sessionId) { deleted.add(sessionId); },
    get(sessionId) {
      return [...records.values()].find(record => record.sessionId === sessionId);
    },
    getByAgent(sessionId, agentId) {
      return records.get(`${sessionId}\0${agentId}`);
    },
    getAllBySessionId(sessionId) {
      return [...records.values()].filter(record => record.sessionId === sessionId);
    },
    async create(record) {
      record.sessionId ??= randomUUID();
      if (deleted.has(record.sessionId)) throw new Error('Session ID was already deleted');
      const saved = { ...record, status: 'active' };
      records.set(`${record.sessionId}\0${record.agentId}`, saved);
      return saved;
    },
    async recordRun() {},
    async finishRun() {},
    async touch() {},
  };
}

async function listen(server) {
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

async function makeRunner(t, modules) {
  const { buildRunnerA2ACardJson, buildRunnerA2ARouter } = modules.runner;
  const { InMemoryTaskStore } = await import('@a2a-js/sdk/server');
  const store = new InMemoryTaskStore();

  const app = modules.express();
  app.use(modules.runnerAuth.runnerAuth);
  app.use(modules.express.json());
  const sessions = [];
  let markPromptStarted;
  let markPromptClosed;
  const promptStarted = new Promise(resolve => { markPromptStarted = resolve; });
  const promptClosed = new Promise(resolve => { markPromptClosed = resolve; });
  let promptResponder = (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write(`data: ${JSON.stringify({ type: 'text_delta', delta: 'from target Runner' })}\n\n`);
    res.write(`data: ${JSON.stringify({
      type: 'tool_end',
      toolName: 'delegate_status',
      isError: false,
      details: { delegateStatus: { status: 'success', artifacts: [] } },
    })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'done', usage: { inputTokens: 7, outputTokens: 3 } })}\n\n`);
    res.end();
  };
  app.post('/sessions', (req, res) => {
    sessions.push(req.body);
    res.json({ sessionId: req.body.sessionId, status: 'created' });
  });
  app.post('/sessions/:sessionId/prompt/stream', (req, res) => {
    markPromptStarted();
    res.once('close', markPromptClosed);
    promptResponder(req, res);
  });
  app.get('/sessions/:sessionId/workspace', (_req, res) => res.json([]));
  app.get('/sessions/:sessionId/workspace/:filename', (_req, res) => {
    res.type('text/plain').send('proxied artifact');
  });

  const server = app.listen(0, '127.0.0.1');
  const baseUrl = await listen(server);
  app.get('/.well-known/agent-card.json', (_req, res) =>
    res.json(buildRunnerA2ACardJson(baseUrl)));
  app.use('/a2a', buildRunnerA2ARouter(store, baseUrl));
  t.after(() => close(server));
  return {
    app,
    baseUrl,
    sessions,
    store,
    promptStarted,
    promptClosed,
    setPromptResponder(responder) { promptResponder = responder; },
  };
}

async function loadModules() {
  process.env.A2A_SHARED_SECRET = 'a2a-refactor-test-secret';
  process.env.DELEGATION_CAPABILITY_SECRET = 'a2a-refactor-test-capability';
  const express = (await import('express')).default;
  const [{ A2AClient }, { buildA2ARouter }, runner, runnerAuth] = await Promise.all([
    import('../src/a2a/client.ts'),
    import('../src/routes/a2a.ts'),
    import('../container/runner/src/a2a/server.ts'),
    import('../container/runner/src/middleware/runner-auth.middleware.ts'),
  ]);
  return { express, A2AClient, buildA2ARouter, runner, runnerAuth };
}

test('Orchestrator A2A Client calls a local Runner A2A Server and streams its Task', async t => {
  const modules = await loadModules();
  const runner = await makeRunner(t, modules);
  const target = { id: 'default', endpoint: runner.baseUrl };
  const registry = {
    get: id => id === 'main' ? { id, delegation: { enabled: true, maxParallel: 2 } } : { id },
    getA2A: id => id === target.id ? target : undefined,
    listA2A: () => [target],
  };
  const sessions = makeSessionStore([{
    sessionId: 'parent',
    agentId: 'main',
    userId: 'user-1',
    mode: 'direct',
    status: 'active',
  }]);
  const router = new modules.A2AClient(registry, sessions);
  const events = [];
  const result = await router.callStream({
    fromAgentId: 'main',
    fromSessionId: 'parent',
    toAgentId: target.id,
    prompt: 'run locally',
    runId: 'local-run',
    parentRunId: 'parent-run',
    waitForResult: true,
    timeoutMs: 5000,
  }, event => events.push(event));

  assert.equal(result.status, 'done', result.errorMessage);
  assert.equal(result.result, 'from target Runner');
  assert.equal(runner.sessions.length, 1);
  assert.equal(runner.sessions[0].mode, 'delegated');
  assert.equal(runner.sessions[0].sessionId, 'parent~ZGVmYXVsdA');
  assert.ok(events.some(event => event.type === 'delegation_end'));
  assert.ok(events.some(event => event.type === 'text_delta' && event.delta === 'from target Runner'));
});

test('Orchestrator refuses a delegation whose source Session is deleting', async () => {
  const modules = await loadModules();
  const target = { id: 'default', endpoint: 'http://127.0.0.1:1' };
  const sessions = makeSessionStore([{
    sessionId: 'parent',
    agentId: 'main',
    userId: 'user-1',
    mode: 'direct',
    status: 'deleting',
  }]);
  const events = [];
  const result = await new modules.A2AClient(
    { getA2A: id => id === target.id ? target : undefined },
    sessions,
  ).callStream({
    fromAgentId: 'main',
    fromSessionId: 'parent',
    toAgentId: target.id,
    prompt: 'must not run after deletion begins',
    runId: 'closed-source-run',
  }, event => events.push(event));

  assert.equal(result.status, 'error');
  assert.equal(result.errorCode, 'SESSION_CLOSED');
  assert.equal(sessions.records.size, 1, 'no delegated Session should be created');
  assert.equal(events.some(event => event.type === 'delegation_start'), false);
});

test('remote A2A relay refuses a child Session already marked for deletion', async t => {
  const modules = await loadModules();
  const child = {
    sessionId: 'parent~ZGVmYXVsdA',
    agentId: 'default',
    userId: 'user-1',
    mode: 'delegated',
    parentSessionId: 'parent',
    status: 'deleting',
  };
  const sessions = makeSessionStore([child]);
  const registry = { getA2A: id => id === 'default' ? { id, endpoint: 'http://127.0.0.1:1' } : undefined };
  const app = modules.express();
  app.use(modules.express.json());
  app.use('/a2a', modules.buildA2ARouter({}, registry, sessions));
  const server = app.listen(0, '127.0.0.1');
  const baseUrl = await listen(server);
  t.after(() => close(server));

  const response = await fetch(`${baseUrl}/a2a/agents/default/protocol/message:stream`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-A2A-Secret': 'a2a-refactor-test-secret',
      'X-Forwarded-User': 'user-1',
    },
    body: JSON.stringify({
      params: {
        message: {
          metadata: {
            'urn:iotbot:delegation:v1': {
              remoteForwarded: true,
              depth: 1,
              toAgentId: 'default',
              forwardedUserId: 'user-1',
              childSessionId: child.sessionId,
              fromSessionId: 'parent',
            },
          },
        },
      },
    }),
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'SESSION_CLOSED');
});

test('delegation directory lists configured remote aliases while peer discovery stays local-only', async t => {
  const modules = await loadModules();
  const { issueDelegationCapability } = await import('../src/orchestrator/delegation-capability.ts');
  const local = { id: 'local-worker', name: 'Local worker', description: 'Local capability', endpoint: 'http://local-worker' };
  const skill = { id: 'inspection', name: 'Inspection', description: 'Interpret measurements', tags: ['quality'], examples: ['Explain a drift in the supplied readings.'] };
  const remote = {
    id: 'remote-alias',
    name: 'Remote specialist',
    description: 'Remote capability',
    a2a: { cardUrl: 'https://remote.example/.well-known/agent-card.json', skills: [{ ...skill, privateConfig: 'fixture-only' }] },
  };
  const fallback = { id: 'fallback-target', name: 'Fallback target', description: 'No explicit route' };
  const caller = { id: 'main', delegation: { enabled: true, allowedTargets: ['remote-alias', 'fallback-target'] } };
  const registry = {
    get: id => id === caller.id ? caller : undefined,
    getA2A: id => [local, remote, fallback].find(agent => agent.id === id),
    listA2A: () => [local, remote, fallback],
  };
  const sessions = makeSessionStore([{
    sessionId: 'directory-parent',
    agentId: caller.id,
    userId: 'directory-user',
    mode: 'direct',
    status: 'active',
  }]);
  const capability = issueDelegationCapability({
    sessionId: 'directory-parent',
    agentId: caller.id,
    userId: 'directory-user',
  });
  const app = modules.express();
  app.use(modules.express.json());
  app.use('/a2a', modules.buildA2ARouter({}, registry, sessions));
  const server = app.listen(0, '127.0.0.1');
  const base = await listen(server);
  t.after(() => close(server));

  const delegated = await fetch(`${base}/a2a/agents`, {
    headers: { 'X-Delegation-Capability': capability },
  });
  assert.deepEqual(await delegated.json(), [{
    id: 'remote-alias',
    name: 'Remote specialist',
    description: 'Remote capability',
    remote: true,
    skills: [skill],
  }]);

  const peer = await fetch(`${base}/a2a/agents`, {
    headers: { 'X-A2A-Secret': process.env.A2A_SHARED_SECRET, 'X-Forwarded-User': 'peer-user' },
  });
  assert.deepEqual(await peer.json(), [{
    id: 'local-worker',
    name: 'Local worker',
    description: 'Local capability',
    remote: false,
    endpoint: 'http://local-worker',
  }]);
});

test('cross-host delegation reads a2a.cardUrl and talks A2A to the Card interface', async t => {
  const modules = await loadModules();
  const runner = await makeRunner(t, modules);
  const target = { id: 'default', endpoint: runner.baseUrl };
  const remoteRegistry = {
    get: id => ({ id }),
    getA2A: id => id === target.id ? target : undefined,
    listA2A: () => [target],
  };
  const remoteSessions = makeSessionStore();
  remoteSessions.indexLoaded = false; // A new Gateway has no previous index but can admit new delegated work.
  const remoteApp = modules.express();
  remoteApp.use(modules.express.json());
  remoteApp.use('/a2a', modules.buildA2ARouter({}, remoteRegistry, remoteSessions));
  const remoteServer = remoteApp.listen(0, '127.0.0.1');
  const remoteUrl = await listen(remoteServer);
  t.after(() => close(remoteServer));
  const runnerCard = () => modules.runner.buildRunnerA2ACardJson(runner.baseUrl);
  // A standard A2A Server: same Runner interface, but without any Agent Bot extension.
  runner.app.get('/plain/.well-known/agent-card.json', (_req, res) => {
    const card = runnerCard();
    res.json({ ...card, capabilities: { ...card.capabilities, extensions: [] } });
  });
  // A Card whose interface points at another origin must never receive the service credential.
  remoteApp.get('/mismatch/.well-known/agent-card.json', (_req, res) => res.json(runnerCard()));

  const targets = [
    { id: 'gateway-specialist', a2a: { cardUrl: `${remoteUrl}/a2a/agents/${target.id}/.well-known/agent-card.json` } },
    { id: 'runner-specialist', a2a: { cardUrl: `${runner.baseUrl}/.well-known/agent-card.json` } },
    { id: 'standard-specialist', a2a: { cardUrl: `${runner.baseUrl}/plain/.well-known/agent-card.json` } },
    { id: 'mismatched-specialist', a2a: { cardUrl: `${remoteUrl}/mismatch/.well-known/agent-card.json` } },
    { id: 'unrouted-specialist' },
  ];
  const sourceSessions = makeSessionStore([{
    sessionId: 'parent-session',
    agentId: 'main',
    userId: 'user-2',
    mode: 'direct',
    status: 'active',
  }]);
  const sourceRouter = new modules.A2AClient({ getA2A: id => targets.find(item => item.id === id) }, sourceSessions);
  const call = (toAgentId, extra = {}) => sourceRouter.call({
    fromAgentId: 'main',
    fromSessionId: 'parent-session',
    toAgentId,
    prompt: `run on ${toAgentId}`,
    runId: `${toAgentId}-run`,
    timeoutMs: 5000,
    ...extra,
  });

  // Through the remote Orchestrator gateway: the delegation profile records the child on the remote host.
  const events = [];
  const gateway = await sourceRouter.callStream({
    fromAgentId: 'main',
    fromSessionId: 'parent-session',
    toAgentId: 'gateway-specialist',
    prompt: 'run across hosts',
    runId: 'gateway-run',
    parentRunId: 'parent-run',
    waitForResult: true,
    timeoutMs: 5000,
  }, event => events.push(event));
  assert.equal(gateway.status, 'done', gateway.errorMessage);
  assert.equal(gateway.result, 'from target Runner');
  assert.ok(events.some(event => event.type === 'delegation_end'));
  const gatewayChild = 'parent-session~Z2F0ZXdheS1zcGVjaWFsaXN0';
  assert.equal(sourceSessions.getByAgent(gatewayChild, 'gateway-specialist').a2aCardUrl, targets[0].a2a.cardUrl);
  assert.equal(sourceSessions.getByAgent(gatewayChild, 'gateway-specialist').agentEndpoint, undefined);
  const remoteChild = remoteSessions.getByAgent(gatewayChild, target.id);
  assert.equal(remoteChild.mode, 'delegated');
  assert.equal(remoteChild.userId, 'user-2');
  assert.equal(remoteChild.agentEndpoint, runner.baseUrl);
  assert.equal(runner.sessions.at(-1).sessionId, gatewayChild);

  // Straight to a Runner's own A2A Server: no Orchestrator is needed on the remote host.
  const direct = await call('runner-specialist');
  assert.equal(direct.status, 'done', direct.errorMessage);
  assert.equal(direct.result, 'from target Runner');
  const directChild = 'parent-session~cnVubmVyLXNwZWNpYWxpc3Q';
  assert.equal(runner.sessions.at(-1).sessionId, directChild);
  assert.equal(runner.sessions.at(-1).mode, 'delegated');

  // Without the delegation profile the Card still gets a plain, standard A2A Task.
  const before = runner.sessions.length;
  const standard = await call('standard-specialist');
  assert.equal(standard.status, 'done', standard.errorMessage);
  assert.equal(standard.result, 'from target Runner');
  assert.equal(runner.sessions.length, before + 1);
  assert.notEqual(runner.sessions.at(-1).mode, 'delegated');

  const mismatched = await call('mismatched-specialist');
  assert.equal(mismatched.status, 'error');
  assert.equal(mismatched.errorCode, 'TARGET_INCOMPATIBLE');

  const unrouted = await call('unrouted-specialist');
  assert.equal(unrouted.status, 'error');
  assert.equal(unrouted.errorCode, 'TARGET_UNAVAILABLE');

  const attachment = await call('runner-specialist', {
    runId: 'attachment-run',
    resolvedAttachments: [{ fileId: 'f1', containerPath: '/workspace/uploads/a.txt', originalName: 'a.txt', mimeType: 'text/plain' }],
  });
  assert.equal(attachment.status, 'error');
  assert.equal(attachment.errorCode, 'ATTACHMENT_UNSUPPORTED');
  assert.equal(runner.sessions.length, before + 1, 'rejected calls never reach the Runner');

  // A peer declares a shared artifact, but this isolated client has no file storage to verify it.
  runner.setPromptResponder((_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write(`data: ${JSON.stringify({ type: 'text_delta', delta: 'made a report' })}\n\n`);
    res.write(`data: ${JSON.stringify({
      type: 'tool_end',
      toolName: 'delegate_status',
      isError: false,
      details: { delegateStatus: { status: 'success', artifacts: ['report.txt'] } },
    })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'done', usage: { inputTokens: 1, outputTokens: 1 } })}\n\n`);
    res.end();
  });
  const artifacts = await call('runner-specialist', { runId: 'artifact-run' });
  assert.equal(artifacts.status, 'error');
  assert.equal(artifacts.errorCode, 'ARTIFACT_FAILED');
  assert.equal(artifacts.artifacts, undefined);
  assert.match(artifacts.errorMessage, /report\.txt|Artifact storage/i);
});

test('Catalog accepts either a local endpoint or a remote a2a.cardUrl, never the removed routing fields', async t => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { AgentRegistry, catalogError } = await import('../src/orchestrator/agent-registry.ts');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'catalog-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const agents = {
    local: { endpoint: 'http://localhost:10001' },
    remote: { a2a: { cardUrl: 'http://localhost:10008/.well-known/agent-card.json' } },
    legacy: { endpoint: 'http://localhost:10002', remoteOrchestrator: 'http://localhost:9001', remoteAgentId: 'x' },
    both: { endpoint: 'http://localhost:10003', a2a: { cardUrl: 'http://b.example/.well-known/agent-card.json' } },
    ftp: { a2a: { cardUrl: 'ftp://b.example/card.json' } },
  };
  for (const [id, def] of Object.entries(agents)) {
    await fs.mkdir(path.join(dir, id));
    await fs.writeFile(path.join(dir, id, 'agent.json'), JSON.stringify({ id, name: id, ...def }));
  }
  assert.match(catalogError(agents.legacy), /removed/);
  assert.match(catalogError(agents.both), /mutually exclusive/);
  assert.match(catalogError(agents.ftp), /HTTP\(S\)/);

  const registry = new AgentRegistry(dir, true);
  await registry.load();
  assert.deepEqual(registry.list().map(agent => agent.id).sort(), ['local', 'remote']);
  assert.equal(registry.get('local').endpoint, 'http://agent-local:9999');
  // In Docker a loopback Card is published on the host, not inside the Orchestrator container.
  assert.equal(registry.get('remote').a2a.cardUrl, 'http://host.docker.internal:10008/.well-known/agent-card.json');
});

test('Runner fails an A2A Task when its Prompt stream ends before a terminal event', async t => {
  const modules = await loadModules();
  const runner = await makeRunner(t, modules);
  runner.setPromptResponder((_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('data: {"type":"text_delta","delta":"unfinished"}\n\n');
  });
  const target = { id: 'default', endpoint: runner.baseUrl };
  const registry = { getA2A: id => id === target.id ? target : undefined };
  const sessions = makeSessionStore([{
    sessionId: 'parent',
    agentId: 'main',
    userId: 'user-1',
    mode: 'direct',
    status: 'active',
  }]);
  const events = [];
  const result = await new modules.A2AClient(registry, sessions).callStream({
    fromAgentId: 'main',
    fromSessionId: 'parent',
    toAgentId: target.id,
    prompt: 'return a truncated stream',
    runId: 'incomplete-run',
    timeoutMs: 5000,
  }, event => events.push(event));

  assert.equal(result.status, 'error');
  assert.equal(result.errorCode, 'STREAM_INCOMPLETE');
  assert.equal(events.some(event => event.type === 'delegation_end'), false);
});

test('cancelling an Orchestrator delegation cancels the Runner A2A Task and Prompt stream', async t => {
  const modules = await loadModules();
  const runner = await makeRunner(t, modules);
  runner.setPromptResponder((_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write('data: {"type":"session_start"}\n\n');
  });
  const target = { id: 'default', endpoint: runner.baseUrl };
  const registry = {
    get: id => id === 'main' ? { id, delegation: { enabled: true, maxParallel: 1 } } : { id },
    getA2A: id => id === target.id ? target : undefined,
  };
  const sessions = makeSessionStore([{
    sessionId: 'parent',
    agentId: 'main',
    userId: 'user-1',
    mode: 'direct',
    status: 'active',
  }]);
  const { issueDelegationCapability } = await import('../src/orchestrator/delegation-capability.ts');
  const { startDelegation } = await import('./helpers/a2a-client.mjs');
  const app = modules.express();
  app.use(modules.express.json());
  app.use('/a2a', modules.buildA2ARouter(new modules.A2AClient(registry, sessions), registry, sessions));
  const server = app.listen(0, '127.0.0.1');
  const baseUrl = await listen(server);
  t.after(() => close(server));
  const capability = issueDelegationCapability({
    sessionId: 'parent',
    agentId: 'main',
    userId: 'user-1',
  }, 60_000);
  const controller = new AbortController();
  const request = await startDelegation(baseUrl, {
    fromAgentId: 'main',
    fromSessionId: 'parent',
    toAgentId: target.id,
    prompt: 'wait until cancelled',
  }, { 'X-Delegation-Capability': capability }, controller.signal);
  const cancelled = assert.rejects(request.done, { name: 'AbortError' });
  await runner.promptStarted;
  controller.abort();
  await Promise.all([cancelled, runner.promptClosed]);
  assert.equal(runner.sessions.length, 1);
});

test('Runner delegation API validates capabilities and replays its SSE result on reconnect', async t => {
  const modules = await loadModules();
  const runner = await makeRunner(t, modules);
  let receivedAccount;
  runner.setPromptResponder((req, res) => {
    receivedAccount = req.body.verifiedAccount;
    res.setHeader('Content-Type', 'text/event-stream');
    res.write(`data: ${JSON.stringify({ type: 'text_delta', delta: 'from target Runner' })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'tool_end', toolName: 'delegate_status', isError: false, details: { delegateStatus: { status: 'success' } } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
    res.end();
  });
  const { issueDelegationCapability } = await import('../src/orchestrator/delegation-capability.ts');
  const target = { id: 'default', endpoint: runner.baseUrl };
  const registry = {
    get: id => id === 'main' ? { id, delegation: { enabled: true, maxParallel: 2 } } : { id },
    getA2A: id => id === target.id ? target : undefined,
    listA2A: () => [target],
  };
  const sessions = makeSessionStore([{
    sessionId: 'parent',
    agentId: 'main',
    userId: 'user-1',
    mode: 'direct',
    status: 'active',
  }]);
  const app = modules.express();
  app.use(modules.express.json());
  app.use('/a2a', modules.buildA2ARouter(new modules.A2AClient(registry, sessions), registry, sessions));
  const server = app.listen(0, '127.0.0.1');
  const baseUrl = await listen(server);
  t.after(() => close(server));
  const capability = issueDelegationCapability({
    sessionId: 'parent',
    agentId: 'main',
    userId: 'user-1',
    userAccount: 'verified-user',
    runId: 'parent-run',
  }, 60_000);
  const body = {
    fromAgentId: 'main',
    fromSessionId: 'parent',
    toAgentId: target.id,
    prompt: 'internal tool request',
    runId: 'tool-run',
    parentRunId: 'parent-run',
    timeoutMs: 5000,
    depth: 0,
    forwardedUserAccount: 'impersonated-user',
  };
  const send = () => fetch(`${baseUrl}/a2a/delegations/stream`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Delegation-Capability': capability,
    },
    body: JSON.stringify(body),
  });

  const first = await send();
  assert.equal(first.status, 200);
  const firstText = await first.text();
  const second = await send();
  assert.equal(second.status, 200);
  assert.equal(await second.text(), firstText);
  assert.equal(runner.sessions.length, 1);
  assert.equal(receivedAccount, 'verified-user');

  const unauthorized = await fetch(`${baseUrl}/a2a/delegations/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(unauthorized.status, 401);
});
