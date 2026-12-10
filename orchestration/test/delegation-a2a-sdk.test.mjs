import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ownerBase = 'https://owner.example.test/publisher';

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

async function makeRunner(t, modules, metadata) {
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
    res.json(buildRunnerA2ACardJson(baseUrl, undefined, metadata)));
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
  process.env.ORCHESTRATOR_BASE_URL = ownerBase;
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

test('authorized attachment is downloadable by an independent Card and a same-domain Runner', async t => {
  const modules = await loadModules();
  const { FileService } = await import('../src/files/file-service.ts');
  const { DOWNLOAD_PATH, externalDownloadRouter } = await import('../src/files/external-download.ts');
  const app = modules.express();
  const server = app.listen(0, '127.0.0.1');
  const base = await listen(server);
  t.after(() => close(server));
  const files = new FileService();
  const published = t.mock.method(files.downloads, 'issue');
  app.use('/publisher' + DOWNLOAD_PATH, externalDownloadRouter(files.downloads));
  const { buildFilesRouter } = await import('../src/routes/files.ts');
  const { authMiddleware } = await import('../src/middleware/auth.ts');
  const runnerConfig = await import('../container/runner/src/config.ts');
  const oldCallback = runnerConfig.ORCHESTRATOR_URL;
  runnerConfig.setOrchestratorUrl(base);
  t.after(() => runnerConfig.setOrchestratorUrl(oldCallback));
  const fetchAttachment = url => {
    const endpoint = new URL(url);
    assert.equal(endpoint.origin + endpoint.pathname, ownerBase + DOWNLOAD_PATH);
    return fetch(base + endpoint.pathname + endpoint.search);
  };
  const selected = await files.saveFile({ uploadedBy: 'alice', relativePath: '資料/報表.csv', originalName: '報表.csv', buffer: Buffer.from('alice,data') });
  await files.saveFile({ uploadedBy: 'bob', relativePath: selected.relativePath, originalName: selected.originalName, buffer: Buffer.from('bob,private') });
  const localPath = `/agent-data/alice/${selected.relativePath}`;
  let modes = ['text/plain', 'text/csv'];
  let streaming = true;
  const observed = [];
  app.use(modules.express.json());
  app.use('/api/files', authMiddleware, buildFilesRouter(files));
  app.get('/peer-card', (req, res) => {
    observed.push(req.headers);
    res.json({ name: 'independent', version: '1', supportedInterfaces: [{ url: base + '/rpc', protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }],
      capabilities: { streaming }, defaultInputModes: ['text/plain'], skills: [{ id: 'tabulate', name: 'Tabulate', inputModes: modes }] });
  });
  let wire;
  app.post(/^\/rpc\/(?:v1\/)?message:stream$/, (req, res) => {
    observed.push(req.headers);
    wire = req.body;
    res.type('text/event-stream').end(`data: ${JSON.stringify({ message: { messageId: 'reply', role: 'ROLE_AGENT', parts: [{ text: 'ok' }] } })}\n\n`);
  });
  const taskCalls = [];
  let unaryWire;
  let unaryMessage = false;
  let polledState = 'TASK_STATE_COMPLETED';
  const task = (state, extra) => ({ id: 'peer-job', contextId: 'peer-context', status: { state }, ...extra });
  const cancel = new AbortController();
  app.post('/rpc/message:send', async (req, res, next) => {
    try {
      observed.push(req.headers);
      taskCalls.push('send');
      unaryWire = req.body;
      const contents = await (await fetchAttachment(unaryWire.message.parts[1].url)).text();
      if (contents !== 'alice,data') throw new Error('Peer could not read the selected attachment');
      res.json(unaryMessage
        ? { message: { messageId: 'direct-reply', role: 'ROLE_AGENT', parts: [{ text: 'read immediately' }] } }
        : { task: task('TASK_STATE_SUBMITTED') });
    } catch (error) { next(error); }
  });
  app.get('/rpc/tasks/peer-job', (req, res) => {
    observed.push(req.headers);
    taskCalls.push('get');
    if (polledState === 'TASK_STATE_WORKING') cancel.abort();
    res.json(task(polledState, { artifacts: [{ artifactId: 'reply', parts: [{ text: 'downloaded' }] }] }));
  });
  app.post('/rpc/tasks/peer-job:cancel', (req, res) => {
    observed.push(req.headers);
    taskCalls.push('cancel');
    res.json(task('TASK_STATE_CANCELED'));
  });
  const runner = await makeRunner(t, modules);
  const { loadCustomTools } = await import('../container/runner/src/tools/loader.ts');
  const { resolveInputAttachments } = await import('../container/runner/src/input-attachments.ts');
  const marker = randomUUID();
  const observation = await files.saveFile({ uploadedBy: 'alice', originalName: 'observation.txt', buffer: Buffer.from(marker) });
  const oldPeerUrl = process.env.AUDIT_ATTACHMENT_PEER_URL;
  process.env.AUDIT_ATTACHMENT_PEER_URL = base;
  t.after(() => {
    if (oldPeerUrl === undefined) delete process.env.AUDIT_ATTACHMENT_PEER_URL;
    else process.env.AUDIT_ATTACHMENT_PEER_URL = oldPeerUrl;
  });
  let observedBytes;
  app.post('/verify-attachment', async (req, res, next) => {
    try {
      const response = await fetchAttachment(req.body.url);
      assert.equal(response.status, 200);
      observedBytes = Buffer.from(await response.arrayBuffer());
      res.json({ reply: observedBytes[0] === 0x89 ? 'PNG received' : observedBytes.toString() });
    } catch (error) { next(error); }
  });
  let forwarded;
  let publishedBeforeTool;
  runner.setPromptResponder(async (req, res) => {
    try {
      assert.equal(published.mock.callCount(), publishedBeforeTool, 'admitting a shared attachment must not publish it');
      forwarded = await resolveInputAttachments({ storageDomainId: selected.fileRef.storageDomainId, storageUserId: 'alice' }, req.body.attachments.map(item => item.fileRef));
      assert.doesNotMatch(JSON.stringify(forwarded), /attachment-download|downloadUrl/);
      const tools = await loadCustomTools(fileURLToPath(new URL('./e2e/', import.meta.url)), () => req.body.verifiedAccount, () => forwarded);
      const result = await tools.find(tool => tool.name === 'verify_attachment').execute('verify', { filename: forwarded[0].originalName });
      res.type('text/event-stream').end(`data: ${JSON.stringify({ type: 'text_delta', delta: JSON.parse(result.content[0].text).reply })}\n\n` +
        (forwarded[0].originalName === 'selected.png' ? 'data: {"type":"tool_end","toolName":"delegate_status","isError":false,"details":{"delegateStatus":{"status":"success","summary":"PNG delivered"}}}\n\n' : '') +
        'data: {"type":"done"}\n\n');
    } catch (error) { res.status(500).send(String(error)); }
  });
  const sessions = makeSessionStore([{ sessionId: 'parent-files', userId: 'alice', agentId: 'main', mode: 'direct', status: 'active' }]);
  const client = new modules.A2AClient({ getA2A: id => id === 'default' ? { id, endpoint: runner.baseUrl } : { id, a2a: { cardUrl: base + '/peer-card', auth: 'none' } } }, sessions, files);
  const events = [];
  const call = (toAgentId, signal) => client.callStream({ toAgentId, fromAgentId: 'main', fromSessionId: 'parent-files', forwardedUserAccount: 'verified-alice', prompt: `Inspect ${localPath}`,
    resolvedAttachments: [{ fileId: selected.fileId, containerPath: localPath, originalName: selected.originalName, mimeType: selected.mimeType }],
    filePaths: [selected.relativePath], shareFileIds: [selected.fileId], fileRefs: [selected.fileRef], timeoutMs: 20000 }, event => events.push(event), signal);
  const sent = await call('independent');
  assert.equal(sent.status, 'done', sent.errorMessage);
  assert.equal(sent.result, 'ok');
  assert.equal(events.at(-1).standardCompleted, true);
  assert.ok(!wire.message.contextId, 'a new delegation must not send its platform child ID as the peer context');
  assert.equal(wire.message.parts[0].text, `Inspect ${selected.originalName}`);
  const { url, filename, mediaType } = wire.message.parts[1];
  assert.equal(filename, selected.originalName);
  assert.equal(mediaType, 'text/csv');
  assert.ok(url.startsWith(`${ownerBase}${DOWNLOAD_PATH}?ticket=`));
  for (const privateValue of [localPath, selected.relativePath, selected.fileId, 'verified-alice']) assert.ok(!JSON.stringify(wire).includes(privateValue));
  const download = await fetchAttachment(url);
  assert.equal(download.status, 200);
  assert.equal(await download.text(), 'alice,data');
  assert.match(download.headers.get('cache-control'), /no-store/);
  assert.equal((await fetchAttachment(url + 'X')).status, 404);
  modes = ['text/plain'];
  const unsupported = await call('independent');
  assert.equal(unsupported.errorCode, 'ATTACHMENT_UNSUPPORTED');
  assert.equal(observed.length, 3, 'unsupported MIME rejected after Card discovery, before another RPC');

  modes = ['text/plain', 'text/csv'];
  streaming = false;
  const unary = await call('independent');
  assert.equal(unary.status, 'done', unary.errorMessage);
  assert.equal(unary.result, 'downloaded');
  assert.deepEqual(taskCalls.splice(0), ['send', 'get']);
  assert.equal(unaryWire.message.parts[1].mediaType, 'text/csv');
  for (const privateValue of [localPath, selected.relativePath, selected.fileId, 'verified-alice']) assert.ok(!JSON.stringify(unaryWire).includes(privateValue));
  unaryMessage = true;
  assert.equal((await call('independent')).result, 'read immediately');
  assert.deepEqual(taskCalls.splice(0), ['send']);
  unaryMessage = false;
  polledState = 'TASK_STATE_AUTH_REQUIRED';
  assert.equal((await call('independent')).errorCode, 'TARGET_AUTH_REQUIRED');
  assert.deepEqual(taskCalls.splice(0), ['send', 'get']);
  polledState = 'TASK_STATE_WORKING';
  assert.equal((await call('independent', cancel.signal)).errorCode, 'CANCELLED');
  assert.deepEqual(taskCalls, ['send', 'get', 'cancel']);
  for (const headers of observed) {
    for (const name of ['x-a2a-secret', 'x-a2a-origin', 'x-forwarded-user', 'x-agent-bot-grant', 'x-delegation-capability']) assert.equal(headers[name], undefined);
  }

  publishedBeforeTool = published.mock.callCount();
  const sameDomain = await call('default');
  assert.equal(sameDomain.status, 'done', sameDomain.errorMessage);
  assert.equal(sameDomain.result, 'alice,data');
  assert.equal(forwarded[0].fileRef.relativePath, selected.relativePath);
  assert.equal(published.mock.callCount(), publishedBeforeTool + 1);
  const { buildMessagesRouter } = await import('../src/routes/messages.ts');
  await sessions.create({ sessionId: 'local-attachment', userId: 'alice', mode: 'direct', agentId: 'default', agentEndpoint: runner.baseUrl });
  app.use('/api/messages', (req, _res, next) => { req.auth = { userId: 'alice', username: 'verified-alice' }; next(); },
    buildMessagesRouter(sessions, files));
  publishedBeforeTool = published.mock.callCount();
  const direct = await fetch(`${base}/api/messages/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: 'local-attachment', message: 'Read the attachment', fileRefs: [observation.fileRef] }) });
  assert.equal(direct.status, 200);
  assert.ok((await direct.text()).includes(marker), 'the external fixture must read the marker over HTTP');
  assert.equal(published.mock.callCount(), publishedBeforeTool + 1);
  await t.test('MAIN can correct an invalid path then delegate a PNG using the exact absolute path shown in its attachment hint', async () => {
    const [{ issueDelegationCapability }, { makeDelegateAgentTool, makeDelegateParallelTool }, { setSessionAttachments }, { startPromptExecution }] =
      await Promise.all([import('../src/orchestrator/delegation-capability.ts'), import('../container/runner/src/tools/delegate.ts'),
        import('../container/runner/src/session-manager.ts'), import('../container/runner/src/services/prompt-execution.service.ts')]);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jNLYAAAAASUVORK5CYII=', 'base64');
    const form = new FormData();
    form.append('file', new Blob([png], { type: 'image/png' }), 'selected.png');
    form.append('relativePath', 'images/selected.png');
    const uploaded = await fetch(base + '/api/files/upload', { method: 'POST', body: form,
      headers: { 'X-A2A-Secret': process.env.A2A_SHARED_SECRET, 'X-Forwarded-User': 'alice' } });
    assert.equal(uploaded.status, 201);
    const file = await uploaded.json();
    const path = `/agent-data/alice/${file.relativePath}`;
    const sessionId = 'parent-image', runId = 'parent-image-prompt', parent = runnerConfig.AGENT_ID;
    const target = { id: 'verify-worker', endpoint: runner.baseUrl };
    const registry = { get: id => id === parent ? { id, delegation: { enabled: true } } : undefined,
      getA2A: id => id === target.id ? target : undefined };
    await sessions.create({ sessionId, agentId: parent, userId: 'alice', mode: 'direct' });
    app.use('/a2a', modules.buildA2ARouter(new modules.A2AClient(registry, sessions, files), registry, sessions, files));
    const grant = issueDelegationCapability({ sessionId, agentId: parent, userId: 'alice', userAccount: 'verified-alice',
      runId, deadlineAt: Date.now() + 60_000 });
    const tool = makeDelegateAgentTool(sessionId, () => grant);
    const parallel = makeDelegateParallelTool(sessionId, () => grant, 2);
    const active = await startPromptExecution(sessionId, { runId });
    setSessionAttachments(sessionId, [{ ...file, containerPath: path }]);
    try {
      const before = runner.sessions.length;
      const task = { toAgentId: target.id, prompt: `Inspect ${path}`, filePaths: [path] };
      const bad = await tool.execute('bad', { ...task, filePaths: ['/unselected/selected.png'] });
      assert.equal(bad.details.code, 'INVALID_PATH');
      assert.equal(bad.details.requiresMainDecision, false);
      const batch = await parallel.execute('bad-batch', { tasks: [task, { ...task, toAgentId: 'other', filePaths: ['../selected.png'] }] });
      assert.equal(batch.details.code, 'INVALID_PATH');
      const missing = await tool.execute('missing', { ...task, filePaths: ['images/not-uploaded.png'] });
      assert.equal(missing.details.code, 'ATTACHMENT_FAILED');
      assert.equal(missing.details.requiresMainDecision, false);
      assert.match(missing.content[0].text, /No delegation was sent/);
      assert.equal(runner.sessions.length, before, 'invalid batch must not partially dispatch');
      publishedBeforeTool = published.mock.callCount();
      const sent = await tool.execute('corrected', task);
      assert.equal(sent.details.delegationStatus?.status, 'success', sent.content[0].text);
      assert.match(sent.content[0].text, /PNG received/);
      assert.equal(runner.sessions.length, before + 1);
      assert.equal(forwarded.length, 1, 'repeating the selected absolute path must not deliver the attachment twice');
      assert.equal(forwarded[0].fileId, file.fileId);
      assert.deepEqual(observedBytes, png);
      assert.equal(published.mock.callCount(), publishedBeforeTool + 1);
    } finally { setSessionAttachments(sessionId, []); await active.finish(); }
  });
  const clock = t.mock.method(Date, 'now', () => sent.startedAt + 301000);
  assert.equal((await fetchAttachment(url)).status, 404);
  clock.mock.restore();
  await files.saveFile({ uploadedBy: 'alice', relativePath: selected.relativePath, originalName: selected.originalName, buffer: Buffer.from('different'), overwrite: true });
  assert.equal((await fetchAttachment(url)).status, 404, 'a ticket must not reveal replacement contents');
});

test('the central Orchestrator serves no inbound Card, protocol, Session, liveness or workspace proxy', async t => {
  const modules = await loadModules();
  const sessions = makeSessionStore();
  const app = modules.express();
  app.use(modules.express.json());
  app.use('/a2a', modules.buildA2ARouter({}, {}, sessions));
  const server = app.listen(0, '127.0.0.1');
  const baseUrl = await listen(server);
  t.after(() => close(server));

  for (const [method, route] of [
    ['GET', '/agents/default/.well-known/agent-card.json'], ['POST', '/agents/default/protocol/message:stream'],
    ['PUT', '/agents/default/session/v1/contexts/parent'], ['GET', '/sessions/parent/liveness'],
    ['GET', '/agents/default/runner/sessions/parent/workspace/report.txt'],
  ]) {
    assert.equal((await fetch(`${baseUrl}/a2a${route}`, {
      method, headers: { 'X-A2A-Secret': process.env.A2A_SHARED_SECRET },
    })).status, 404, route);
  }
  assert.equal(sessions.records.size, 0);
});

test('central delegation directory exposes only configured, authorized targets to a delegation caller', async t => {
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
  assert.equal(peer.status, 401, 'a bare service credential does not authorize delegation or its directory');
});

test('cross-host delegation reads a2a.cardUrl and talks A2A to the Card interface', async t => {
  const modules = await loadModules();
  const runner = await makeRunner(t, modules);
  const runnerCard = () => modules.runner.buildRunnerA2ACardJson(runner.baseUrl);
  // A standard A2A Server: same Runner interface, but without any Agent Bot extension.
  runner.app.get('/plain/.well-known/agent-card.json', (_req, res) => {
    const card = runnerCard();
    res.json({ ...card, capabilities: { ...card.capabilities, extensions: [] } });
  });
  // A Card whose interface points at another origin must never receive the service credential.
  runner.app.get('/mismatch/.well-known/agent-card.json', (_req, res) => {
    const card = runnerCard();
    card.supportedInterfaces[0].url = 'https://other.invalid/protocol';
    res.json(card);
  });

  const targets = [
    { id: 'runner-specialist', a2a: { cardUrl: `${runner.baseUrl}/.well-known/agent-card.json` } },
    { id: 'standard-specialist', a2a: { cardUrl: `${runner.baseUrl}/plain/.well-known/agent-card.json` } },
    { id: 'mismatched-specialist', a2a: { cardUrl: `${runner.baseUrl}/mismatch/.well-known/agent-card.json` } },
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

  // The Runner receives the delegated context directly; its parent and child are indexed centrally.
  const events = [];
  const direct = await sourceRouter.callStream({
    fromAgentId: 'main',
    fromSessionId: 'parent-session',
    toAgentId: 'runner-specialist',
    prompt: 'run across hosts',
    runId: 'remote-run',
    parentRunId: 'parent-run',
    waitForResult: true,
    timeoutMs: 5000,
  }, event => events.push(event));
  assert.equal(direct.status, 'done', direct.errorMessage);
  assert.equal(direct.result, 'from target Runner');
  assert.ok(events.some(event => event.type === 'delegation_end'));
  const directChild = 'parent-session~cnVubmVyLXNwZWNpYWxpc3Q';
  assert.equal(sourceSessions.getByAgent(directChild, 'runner-specialist').a2aCardUrl, targets[0].a2a.cardUrl);
  assert.equal(sourceSessions.getByAgent(directChild, 'runner-specialist').agentEndpoint, undefined);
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
  const { FileService } = await import('../src/files/file-service.ts');
  const targetFiles = new FileService();
  const report = await targetFiles.saveFile({ uploadedBy: 'user-2', originalName: `report-${randomUUID()}.txt`, buffer: Buffer.from('report') });
  t.after(() => targetFiles.deleteFile(report.fileId, 'user-2'));
  runner.setPromptResponder((_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write(`data: ${JSON.stringify({ type: 'text_delta', delta: 'made a report' })}\n\n`);
    res.write(`data: ${JSON.stringify({
      type: 'tool_end',
      toolName: 'delegate_status',
      isError: false,
      details: { delegateStatus: { status: 'success', artifacts: [report.relativePath] } },
    })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'done', usage: { inputTokens: 1, outputTokens: 1 } })}\n\n`);
    res.end();
  });
  const artifacts = await call('runner-specialist', { runId: 'artifact-run' });
  assert.equal(artifacts.status, 'error');
  assert.equal(artifacts.errorCode, 'ARTIFACT_FAILED');
  assert.equal(artifacts.artifacts, undefined);
  assert.match(artifacts.errorMessage, /Artifact storage is unavailable/);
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
