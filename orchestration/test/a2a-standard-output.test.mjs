import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { AgentCard, Message, StreamResponse, Task } from '@a2a-js/sdk';
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore } from '@a2a-js/sdk/server';
import { restHandler, UserBuilder } from '@a2a-js/sdk/server/express';

const pdf = text => {
  const stream = `BT /F1 14 Tf 50 700 Td (${text}) Tj ET`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let doc = '%PDF-1.4\n';
  const offsets = [0];
  for (const [i, obj] of objects.entries()) {
    offsets.push(doc.length);
    doc += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  }
  const start = doc.length;
  doc += `xref\n0 ${offsets.length}\n0000000000 65535 f \n` + offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  return Buffer.from(doc + `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`);
};
const raw = (bytes, filename = 'report.pdf', mediaType = 'application/pdf') => ({ raw: bytes.toString('base64'), filename, mediaType });
const message = parts => Message.fromJSON({ messageId: randomUUID(), role: 'ROLE_AGENT', parts });
const artifact = (artifactId, parts) => ({ artifactId, parts });
const task = (state, artifacts = [], id = 'job') => ({ id, contextId: 'peer-context', status: { state: `TASK_STATE_${state}` }, artifacts });
const update = (item, append, lastChunk) => ({ artifactUpdate: { taskId: 'job', contextId: 'peer-context', artifact: item, append, lastChunk } });
const status = (state, taskId = 'job') => ({ statusUpdate: { taskId, contextId: 'peer-context', status: { state: `TASK_STATE_${state}` } } });

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}
async function close(server) {
  const closing = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  server.closeAllConnections();
  await closing;
}

test('standard A2A outputs are imported only for the receiver and only on confirmed completion', async t => {
  const root = await fs.mkdtemp(path.join(fileURLToPath(new URL('../', import.meta.url)), '.a2a-output-'));
  const publisherApp = express(), peerApp = express();
  const publisher = await listen(publisherApp), peer = await listen(peerApp);
  const publisherUrl = `http://publisher.test:${publisher.server.address().port}`;
  const env = {
    FILE_ROOT: path.join(root, 'files'), LOGS_DIR: path.join(root, 'logs'), SESSION_ROOT: path.join(root, 'sessions'),
    ORCHESTRATOR_BASE_URL: publisherUrl, A2A_SHARED_SECRET: 'standard-output-fixture', STORAGE_DOMAIN_ID: 'fixture-files',
    EXECUTION_POLICY_FILE: fileURLToPath(new URL('../agents/runtime-policy.json', import.meta.url)),
    MAX_FILE_SIZE_MB: '1', CONTAINER_FILE_ROOT: '/agent-data',
  };
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    await Promise.all([close(publisher.server), close(peer.server)]);
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const [{ A2AClient }, { FileService }, { initializeStorageRoot }, { externalDownloadRouter, DOWNLOAD_PATH }, { buildFilesRouter }, { authMiddleware }] = await Promise.all([
    import('../src/a2a/client.ts'), import('../src/files/file-service.ts'), import('../src/files/shared-storage.ts'),
    import('../src/files/external-download.ts'), import('../src/routes/files.ts'), import('../src/middleware/auth.ts'),
  ]);
  await initializeStorageRoot(env.FILE_ROOT, env.STORAGE_DOMAIN_ID);
  const files = new FileService();
  publisherApp.use(DOWNLOAD_PATH, externalDownloadRouter(files.downloads));
  publisherApp.use('/api/files', authMiddleware, buildFilesRouter(files));
  const asUser = user => ({ 'X-A2A-Secret': env.A2A_SHARED_SECRET, 'X-Forwarded-User': user });
  const requestHeaders = [];
  peerApp.use((req, _res, next) => { requestHeaders.push({ path: req.path, headers: req.headers }); next(); });
  peerApp.use(express.json());
  let streaming = false, managed = false;
  let modes = ['application/pdf', 'text/plain'];
  const card = (base, config = {}) => AgentCard.fromJSON({ name: 'External PDF service', version: '1',
    supportedInterfaces: [{ url: peer.origin + base, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }],
    capabilities: { streaming }, defaultInputModes: ['text/plain', 'text/csv'], defaultOutputModes: modes, ...config });
  const realCard = card('/convert', { defaultOutputModes: ['text/plain'], skills: [{ id: 'pdf', name: 'PDF from CSV',
    inputModes: ['text/plain', 'text/csv'], outputModes: ['application/pdf'] }] });
  peerApp.get('/convert-card', (_req, res) => res.json(AgentCard.toJSON(realCard)));
  peerApp.get('/script-card', (_req, res) => res.json(AgentCard.toJSON(card('/script', managed ? { capabilities: { streaming: true, extensions: [
    { uri: 'urn:iotbot:delegation:v1' }, { uri: 'urn:agent-bot:shared-files:v1', params: { storageDomainId: env.STORAGE_DOMAIN_ID } },
  ] } } : {}))));
  const outputURL = (filename = 'report.pdf', endpoint = peer.origin + '/result') => ({ filename, mediaType: 'application/pdf', url: endpoint });
  const userBuilder = UserBuilder.noAuthentication;
  let generated;
  const peerExecutor = {
    async execute(ctx, bus) {
      const { content, filename, mediaType } = ctx.userMessage.parts[1];
      assert.equal(content.$case, 'url');
      assert.equal(new URL(content.value).origin, publisherUrl);
      assert.equal(new URL(content.value).pathname, DOWNLOAD_PATH);
      assert.equal(filename, 'input.csv');
      assert.equal(mediaType, 'text/csv');
      assert.deepEqual(ctx.request.configuration.acceptedOutputModes, ['application/pdf']);
      // Private fixture DNS resolves only this name, only for the peer's individual outbound GET.
      const response = await new Promise((resolve, reject) => http.get(content.value, { family: 4, lookup(name, _opts, cb) {
        assert.equal(name, 'publisher.test'); cb(null, '127.0.0.1', 4);
      } }, resolve).once('error', reject));
      assert.equal(response.statusCode, 200);
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      const input = Buffer.concat(chunks).toString('utf8');
      assert.equal(input.split('\n')[0], 'project,amount');
      generated = pdf(input.trim().split('\n')[1].replace(',', ': '));
      bus.publish(AgentEvent.message(message([outputURL()])));
      bus.finished();
    },
  };
  peerApp.use('/convert', restHandler({ userBuilder, requestHandler: new DefaultRequestHandler(realCard, new InMemoryTaskStore(), peerExecutor) }));
  let downloads = 0, redirected = 0;
  peerApp.get('/result', (_req, res) => { downloads++; res.type('application/pdf').send(generated); });
  peerApp.get('/redirect', (_req, res) => res.redirect(peer.origin + '/must-not-fetch'));
  peerApp.get('/must-not-fetch', (_req, res) => { redirected++; res.type('application/pdf').send(generated); });
  peerApp.get('/mismatch', (_req, res) => res.type('text/html').send('not a PDF'));
  peerApp.get('/oversize', (_req, res) => { res.type('application/pdf').write(Buffer.alloc(1024 * 1024)); res.end('x'); });
  peerApp.get('/slow', (_req, res) => { res.type('application/pdf').write('%PDF'); });
  let reply, poll, stream, oversizedWire = false;
  const wireMessages = [];
  const handler = {
    getAgentCard: async () => card('/script'), sendMessage: req => reply(req), getTask: req => poll(req),
    async *sendMessageStream(req) { for (const event of stream(req)) yield StreamResponse.fromJSON(event); },
  };
  peerApp.use('/script', (_req, res, next) => {
    if (_req.body?.message) wireMessages.push(_req.body.message);
    if (!oversizedWire) return next();
    const megabyte = ' '.repeat(1024 * 1024);
    const terminal = JSON.stringify({ message: Message.toJSON(message([{ text: 'must not be parsed' }])) });
    if (!streaming) return res.type('application/json').end(megabyte.repeat(8) + terminal);
    res.type('text/event-stream');
    for (let i = 0; i < 8; i++) res.write(`:${megabyte}\n\n`);
    res.end(`data: ${terminal}\n\n`);
  });
  peerApp.use('/script', restHandler({ userBuilder, requestHandler: handler }));
  const registry = { getA2A: id => ({ id, a2a: { cardUrl: peer.origin + '/' + (id === 'convert' ? 'convert' : 'script') + '-card',
    auth: id === 'service' ? 'service' : 'none' } }) };
  const client = new A2AClient(registry, undefined, files);
  const call = (overrides = {}, caller = client) => {
    const events = [];
    return caller.callStream({ fromSessionId: 'source', fromAgentId: 'main', toAgentId: 'script', forwardedUserId: 'alice',
      prompt: 'Prepare the report', timeoutMs: 8_000, ...overrides }, event => events.push(event)).then(result => ({ result, events, end: events.at(-1) }));
  };
  const downloadCard = async (result, user = 'alice', index = 0) => {
    const card = JSON.parse([...result.result.matchAll(/```file-card\n(.+)\n```/g)][index][1]);
    assert.equal(card.downloadPath, '/api/files/' + result.artifacts[index].fileId);
    assert.match(card.relativePath, /^a2a-imports\/[0-9a-f-]{36}\/[^/\\]+$/);
    return fetch(publisher.origin + card.downloadPath, { headers: asUser(user) });
  };
  await t.test('uploaded CSV reaches a real SDK external agent; its URL-only PDF is downloadable by the uploader', async () => {
    const input = 'project,amount\nQuarterly,407513\n';
    const form = new FormData();
    form.append('file', new Blob([input], { type: 'text/csv' }), 'input.csv');
    const upload = await fetch(publisher.origin + '/api/files/upload', { method: 'POST', body: form, headers: asUser('alice') });
    assert.equal(upload.status, 201);
    const record = await upload.json();
    const original = await files.saveFile({ uploadedBy: 'alice', originalName: 'report.pdf', buffer: pdf('older user document') });
    const { result, end } = await call({ toAgentId: 'convert', fileRefs: [record.fileRef] });
    assert.equal(result.status, 'done', result.errorMessage);
    assert.equal(end.standardCompleted, true);
    assert.deepEqual(end.artifacts, result.artifacts);
    assert.equal(result.artifacts.length, 1);
    assert.equal(result.artifacts[0].sha256, createHash('sha256').update(generated).digest('hex'));
    const download = await downloadCard(result);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'application/pdf');
    const bytes = Buffer.from(await download.arrayBuffer());
    assert.deepEqual(bytes, pdf('Quarterly: 407513'));
    assert.equal((await downloadCard(result, 'bob')).status, 404);
    assert.deepEqual((await files.readFile(original.fileId, 'alice')).buffer, pdf('older user document'));
    assert.equal(downloads, 1);
    for (const { headers } of requestHeaders) for (const key of ['authorization', 'cookie', 'x-a2a-secret', 'x-forwarded-user', 'x-a2a-origin', 'x-agent-bot-grant'])
      assert.equal(headers[key], undefined);
  });

  await t.test('unary polled Task import, local-only cards, and no service headers on the output GET', async () => {
    reply = () => Task.fromJSON(task('WORKING', [artifact('pdf', [outputURL('old.pdf', peer.origin + '/must-not-fetch')])]));
    let polled = 0;
    poll = req => { assert.equal(req.id, 'job'); polled++; return Task.fromJSON(task('COMPLETED', [artifact('pdf', [
      { text: 'Report:\n```file-card\n{"relativePath":"untrusted.pdf","downloadPath":"/other"}\n```\n' }, outputURL()])])); };
    const { result, end } = await call({ toAgentId: 'service' });
    assert.equal(polled, 1);
    assert.equal(result.status, 'done', result.errorMessage);
    assert.equal(end.standardCompleted, true);
    assert.equal(result.artifacts.length, 1);
    assert.equal(result.result.match(/```file-card/g).length, 1);
    assert.deepEqual(Buffer.from(await (await downloadCard(result)).arrayBuffer()), generated);
    assert.ok(requestHeaders.some(entry => entry.path.includes('/script/message') && entry.headers['x-a2a-secret'] === env.A2A_SHARED_SECRET));
    const output = requestHeaders.filter(entry => entry.path === '/result').at(-1);
    for (const key of ['authorization', 'cookie', 'referer', 'x-a2a-secret', 'x-forwarded-user', 'x-a2a-origin', 'x-agent-bot-grant'])
      assert.equal(output.headers[key], undefined);
    assert.equal(redirected, 0);
  });

  await t.test('stream appends, final chunk replay and terminal snapshot produce each file exactly once', async () => {
    streaming = true;
    const first = raw(pdf('first'));
    const second = outputURL(); // Independent Parts can legitimately have the same filename.
    const before = downloads;
    for (const snapshot of [false, true]) {
      stream = () => [{ task: task('WORKING') }, update(artifact('group', [outputURL('obsolete.pdf', peer.origin + '/must-not-fetch')]), false, false),
        update(artifact('group', [first]), false, false), update(artifact('group', [second]), true, true),
        { task: task('WORKING', [artifact('group', [first, second])]) }, update(artifact('group', [second]), true, true),
        ...(snapshot ? [{ task: task('COMPLETED', [artifact('group', [first, second])]) }] : [status('COMPLETED')])];
      const { result, end } = await call();
      assert.equal(result.status, 'done', result.errorMessage);
      assert.equal(end.standardCompleted, true);
      assert.equal(result.artifacts.length, 2);
      assert.notEqual(result.artifacts[0].sourcePath, result.artifacts[1].sourcePath);
      for (const [i, expected] of [pdf('first'), generated].entries())
        assert.deepEqual(Buffer.from(await (await downloadCard(result, 'alice', i)).arrayBuffer()), expected);
    }
    assert.equal(downloads, before + 2);
    assert.equal(redirected, 0);
    stream = () => [{ task: task('WORKING') }, update(artifact('text', [{ text: 'in progress' }]), false, false),
      { task: task('COMPLETED', [artifact('text', [{ text: 'replaced final text' }])]) }];
    const { result, events } = await call();
    assert.ok(events.some(event => event.type === 'text_delta' && event.delta === 'in progress'));
    assert.equal(result.result, 'replaced final text');
    streaming = false;
  });

  await t.test('direct turns bind the assigned context and continue only the Task that requested input', async () => {
    const { sendStandardMessage } = await import('../src/a2a/standard-message.ts');
    const direct = (messageId, extra = {}) => sendStandardMessage({
      card: card('/script'), cardUrl: peer.origin + '/script-card', interfaceUrl: peer.origin + '/script',
    }, { direct: true, prompt: 'A new turn', messageId, files, owner: 'alice', signal: AbortSignal.timeout(6000),
      deadlineAt: Date.now() + 6000, cancelTimeoutMs: 200, anonymous: true,
      headers: { ...asUser('alice'), Authorization: 'Bearer fixture-only', 'X-Agent-Bot-Grant': 'private', Cookie: 'private=1' },
      progress: () => assert.fail('superseded direct progress must never reach the UI'), ...extra });
    const before = requestHeaders.length, sent = wireMessages.length, beforeDownloads = downloads;
    streaming = false;
    reply = () => Task.fromJSON(task('SUBMITTED', [artifact('draft', [outputURL()])]));
    poll = () => Task.fromJSON({ ...task('INPUT_REQUIRED'), status: { state: 'TASK_STATE_INPUT_REQUIRED', message: {
      messageId: 'clarification', role: 'ROLE_AGENT', parts: [{ text: 'Which quarter?' }],
    } } });
    const selected = await files.saveFile({ uploadedBy: 'alice', relativePath: 'selected/facts.csv', originalName: 'facts.csv', buffer: Buffer.from('quarter,amount') });
    const waiting = await direct('first', { fileRefs: [selected.fileRef], prompt: `Read /agent-data/${selected.storagePath}` });
    assert.deepEqual(waiting, { contextId: 'peer-context', inputTaskId: 'job', text: 'Which quarter?', artifacts: [] });
    assert.equal(downloads, beforeDownloads, 'unconfirmed draft was not imported');
    streaming = true;
    stream = () => [{ task: task('WORKING') }, update(artifact('answer', [{ text: 'draft text' }]), false, false),
      { task: task('COMPLETED', [artifact('answer', [{ text: 'Authoritative answer' }, outputURL()])]) }];
    const final = await direct('continued', { contextId: waiting.contextId, taskId: waiting.inputTaskId });
    assert.equal(final.text, 'Authoritative answer');
    assert.equal(final.contextId, 'peer-context');
    assert.equal(final.inputTaskId, undefined);
    assert.equal(final.artifacts.length, 1);
    assert.deepEqual((await files.readFile(final.artifacts[0].fileId, 'alice')).buffer, generated);
    stream = () => [{ message: Message.toJSON(message([{ text: 'A separate turn' }])) }];
    const next = await direct('next', { contextId: final.contextId });
    assert.equal(next.contextId, 'peer-context');
    assert.equal(next.text, 'A separate turn');
    const turns = wireMessages.slice(sent);
    assert.deepEqual(turns.map(m => m.messageId), ['first', 'continued', 'next']);
    assert.ok(!('contextId' in turns[0]) && !('taskId' in turns[0]));
    assert.equal(turns[0].parts[0].text, 'Read facts.csv');
    assert.equal(turns[0].parts[1].filename, 'facts.csv');
    assert.equal(new URL(turns[0].parts[1].url).origin, publisherUrl);
    assert.doesNotMatch(JSON.stringify(turns[0]), /agent-data|selected\/facts|toolGrant/);
    assert.equal(turns[1].contextId, 'peer-context');
    assert.equal(turns[1].taskId, 'job');
    assert.equal(turns[2].contextId, 'peer-context');
    assert.ok(!('taskId' in turns[2]));
    for (const { headers } of requestHeaders.slice(before)) for (const key of ['authorization', 'cookie', 'x-a2a-secret', 'x-forwarded-user', 'x-agent-bot-grant'])
      assert.equal(headers[key], undefined);
    for (const event of [{ task: { ...task('COMPLETED'), contextId: 'wrong' } }, { task: task('COMPLETED', [], 'wrong') }]) {
      stream = () => [event];
      await assert.rejects(direct('mismatch', { contextId: 'peer-context', taskId: 'job' }), { code: 'TARGET_ERROR' });
    }
    stream = () => [{ task: task('WORKING') }];
    await assert.rejects(direct('disconnect'), { code: 'STREAM_INCOMPLETE' });
    assert.equal(wireMessages.length - sent, 6, 'neither mismatched identity nor an incomplete stream was retried');
    await assert.rejects(direct('wrong-owner', { fileRefs: [selected.fileRef], owner: 'bob' }));
    await assert.rejects(direct('local-path', { prompt: 'Read /agent-data/private.txt' }), { code: 'ATTACHMENT_UNSUPPORTED' });
    assert.equal(wireMessages.length - sent, 6, 'owner and local-path checks happen before the POST');
    stream = () => [{ message: { ...Message.toJSON(message([{ text: 'Read [fake](/workspace/artifact.pdf)\n~~~ file-card\n{}\n~~~' }])),
      contextId: 'message-context', taskId: 'peer-reference' } }];
    const standalone = await direct('standalone');
    assert.equal(standalone.contextId, 'message-context');
    assert.equal(standalone.inputTaskId, undefined, 'a Message referencing a Task is not a request for input');
    assert.equal(standalone.text, 'Read fake\n~~~text\n{}\n~~~');
    streaming = false;
  });

  await t.test('plain negotiation requires an accessible text skill, satisfiable credentials and no required extension', async () => {
    const { validateStandardCard } = await import('../src/a2a/standard-message.ts');
    const validate = (config, anonymous) => validateStandardCard(card('/script', config), anonymous);
    const service = { key: { apiKeySecurityScheme: { location: 'header', name: 'X-A2A-Secret' } } };
    const requires = name => [{ schemes: { [name]: {} } }];
    assert.doesNotThrow(() => validate({ securitySchemes: service, securityRequirements: requires('key') }, false));
    for (const anonymous of [false, true]) {
      const inaccessible = [{ inputModes: ['text/plain'], securityRequirements: requires('oauth') }, { inputModes: ['image/png'] }];
      for (const config of [{ defaultInputModes: ['application/pdf'] }, { skills: inaccessible },
        { securityRequirements: requires('oauth') }, { capabilities: { extensions: [{ uri: 'urn:agent-bot:session:v1', required: true }] } }])
        assert.throws(() => validate(config, anonymous), { code: 'TARGET_INCOMPATIBLE' });
      assert.doesNotThrow(() => validate({ skills: [...inaccessible, { inputModes: ['text/*'] }] }, anonymous));
    }
    assert.throws(() => validate({ securitySchemes: service, securityRequirements: requires('key') }, true), { code: 'TARGET_INCOMPATIBLE' });
    assert.doesNotThrow(() => validate({ securitySchemes: service, securityRequirements: [...requires('key'), {}] }, true));
  });

  await t.test('the service transport uses the advertised tenant and refuses RPC redirects', async () => {
    const { sendStandardMessage } = await import('../src/a2a/standard-message.ts');
    let posts = 0, redirectedPosts = 0;
    peerApp.post('/tenant-agent/reports/message:send', (req, res) => {
      assert.equal(req.headers['x-a2a-secret'], env.A2A_SHARED_SECRET);
      if (++posts === 1) return res.json({ message: Message.toJSON(message([{ text: 'Reports tenant' }])) });
      res.redirect(307, publisher.origin + '/no-rpc');
    });
    publisherApp.post('/no-rpc', (_req, res) => { redirectedPosts++; res.sendStatus(500); });
    const api = { url: peer.origin + '/tenant-agent', tenant: 'reports', protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' };
    const target = { cardUrl: peer.origin + '/script-card', interfaceUrl: api.url, card: card('/tenant-agent', { supportedInterfaces: [api] }) };
    const send = () => sendStandardMessage(target, { messageId: randomUUID(), prompt: 'Hello', direct: true, anonymous: false,
      headers: asUser('alice'), signal: AbortSignal.timeout(6000), deadlineAt: Date.now() + 6000, cancelTimeoutMs: 200 });
    assert.equal((await send()).text, 'Reports tenant');
    await assert.rejects(send());
    assert.equal(posts, 2);
    assert.equal(redirectedPosts, 0);
  });

  await t.test('a trusted plain child is marked for local cleanup before dispatch, but never replaces a managed binding', async () => {
    let child, marked = 0;
    const source = { sessionId: 'source', agentId: 'main', userId: 'alice', mode: 'direct', status: 'active' };
    const store = {
      get: () => source, getByAgent: (id, agent) => id === source.sessionId && agent === source.agentId ? source : child,
      async create(record) { child = record; },
      async markStandardPeer(id, agent) { assert.equal(id, child.sessionId); assert.equal(agent, child.agentId); marked++; },
    };
    streaming = false;
    reply = () => { assert.equal(marked, 1); return message([{ text: 'plain response' }]); };
    const peerClient = new A2AClient(registry, store, files);
    const first = await call({ toAgentId: 'service' }, peerClient);
    assert.equal(first.result.status, 'done', first.result.errorMessage);
    assert.equal(child.a2aPublicPeer, undefined);
    child.a2aCleanup = { cardUrl: peer.origin + '/script-card' };
    const before = wireMessages.length;
    const changed = await call({ toAgentId: 'service' }, peerClient);
    assert.equal(changed.result.errorCode, 'TARGET_INCOMPATIBLE');
    assert.equal(marked, 1);
    assert.equal(wireMessages.length, before);
  });

  await t.test('file-only inline standalone Message works without filename; errors never leave partial files', async () => {
    reply = () => message([raw(pdf('inline'), '')]);
    const { result, end } = await call();
    assert.equal(result.status, 'done', result.errorMessage);
    assert.equal(end.standardCompleted, true);
    assert.match(result.artifacts[0].sourcePath, /\/attachment\.pdf$/);
    assert.deepEqual(Buffer.from(await (await downloadCard(result)).arrayBuffer()), pdf('inline'));
    reply = () => message([{ url: peer.origin + '/result', metadata: { storageUserId: 'bob', path: '../forged.pdf' } }]);
    const unnamed = (await call()).result;
    assert.equal(unnamed.status, 'done', unnamed.errorMessage);
    assert.equal(unnamed.artifacts[0].originalName, 'attachment.pdf');
    assert.deepEqual(Buffer.from(await (await downloadCard(unnamed)).arrayBuffer()), generated);

    const before = (await files.listByUser('alice')).map(f => f.fileId).sort();
    const oversized = Buffer.alloc(1024 * 1024 + 1);
    const cases = [
      outputURL('../escape.pdf'), outputURL('C:\\data\\report.pdf'), outputURL('NUL.pdf'), outputURL('report.png'),
      outputURL('report.pdf', publisher.origin + '/must-not-fetch'), outputURL('report.pdf', peer.origin.replace('://', '://user:pw@') + '/result'),
      outputURL('report.pdf', peer.origin + '/result#'), outputURL('report.pdf', peer.origin + '/redirect'), outputURL('report.pdf', 'file:///local.pdf'),
      outputURL('report.pdf', peer.origin + '/mismatch'), outputURL('report.pdf', peer.origin + '/oversize'),
      raw(Buffer.from('MZexecutable')), raw(Buffer.from('blocked'), 'tool.exe', 'application/octet-stream'), raw(oversized),
    ];
    for (const file of cases) {
      reply = () => message([raw(pdf('must not persist'), 'draft.pdf'), file]);
      const { result, end } = await call();
      assert.equal(result.errorCode, 'ARTIFACT_FAILED', result.errorMessage);
      assert.equal(end.type, 'delegation_error');
      assert.equal(result.artifacts, undefined);
    }
    reply = () => message(Array(9).fill(raw(pdf('nine'))));
    assert.equal((await call()).result.errorCode, 'ARTIFACT_FAILED');
    reply = () => message([raw(oversized.subarray(0, 700_000)), raw(oversized.subarray(0, 700_000))]);
    assert.equal((await call()).result.errorCode, 'ARTIFACT_FAILED');
    reply = () => message([outputURL('slow.pdf', peer.origin + '/slow')]);
    assert.equal((await call({ timeoutMs: 250 })).result.errorCode, 'TIMEOUT');
    assert.ok(requestHeaders.some(entry => entry.path === '/slow'));
    reply = () => message([outputURL()]);
    assert.equal((await call({ forwardedUserId: undefined })).result.errorCode, 'ARTIFACT_FAILED');
    assert.equal((await call({}, new A2AClient(registry))).result.errorCode, 'ARTIFACT_FAILED');
    assert.equal(redirected, 0);
    assert.deepEqual((await files.listByUser('alice')).map(f => f.fileId).sort(), before);
    assert.deepEqual(await files.listByUser('bob'), []);
  });

  await t.test('advertised and chunked response bodies stop at 8 MiB before SDK JSON/SSE parsing', async () => {
    oversizedWire = true;
    for (const streamMode of [false, true]) {
      streaming = streamMode;
      const { result, end } = await call();
      assert.equal(result.errorCode, 'ARTIFACT_FAILED', result.errorMessage);
      assert.match(result.errorMessage, /exceeds the output limit/);
      assert.equal(end.type, 'delegation_error');
    }
    oversizedWire = false;
  });

  await t.test('a failing local storage write rolls back previous files in the handoff', async t => {
    streaming = false;
    const before = (await files.listByUser('alice')).map(f => f.fileId).sort();
    const save = files.saveFile.bind(files);
    let writes = 0;
    t.mock.method(files, 'saveFile', params => {
      if (++writes === 2) throw new Error('test disk full');
      return save(params);
    });
    reply = () => message([raw(pdf('one')), raw(pdf('two'))]);
    const { result, end } = await call();
    assert.equal(result.errorCode, 'ARTIFACT_FAILED');
    assert.equal(end.type, 'delegation_error');
    assert.equal(writes, 2);
    assert.deepEqual((await files.listByUser('alice')).map(f => f.fileId).sort(), before);
  });

  await t.test('managed shared refs use the per-file authorization path even when HTTP downloads are off', async () => {
    streaming = managed = true;
    const ref = { storageDomainId: env.STORAGE_DOMAIN_ID, relativePath: 'selected.csv' };
    const grant = { ...ref, toolGrant: 'scoped-issuer-proof' };
    let authorized = 0, wire;
    const caller = new A2AClient(registry, undefined, { downloads: { enabled: false }, authorizeToolInputs(refs, owner, deadline) {
      assert.deepEqual(refs, [ref]);
      assert.equal(owner, 'alice');
      assert.ok(deadline > Date.now());
      authorized++;
      return [grant];
    } });
    stream = req => { wire = req.message; return [{ task: task('COMPLETED') }]; };
    const { result } = await call({ toAgentId: 'service', fileRefs: [ref] }, caller);
    assert.equal(result.status, 'done', result.errorMessage);
    assert.equal(authorized, 1);
    assert.deepEqual(wire.metadata['urn:agent-bot:shared-files:v1'].inputs, [grant]);
    assert.deepEqual(wire.parts.map(p => p.content.$case), ['text']);
    managed = false;
  });

  await t.test('failed, incomplete, and mismatched Tasks never download or persist early artifacts', async () => {
    streaming = true;
    const before = downloads, count = (await files.listByUser('alice')).length;
    for (const [ending, code] of [[status('FAILED'), 'REMOTE_ERROR'], [status('CANCELED'), 'CANCELLED'],
      [status('INPUT_REQUIRED'), 'TARGET_INPUT_REQUIRED'], [null, 'STREAM_INCOMPLETE'], [status('COMPLETED', 'other'), 'TARGET_ERROR']]) {
      stream = () => [{ task: task('WORKING') }, update(artifact('report', [outputURL()]), false, true), ...(ending ? [ending] : [])];
      const { result, end } = await call();
      assert.equal(result.errorCode, code, result.errorMessage);
      assert.equal(end.type, 'delegation_error');
      assert.equal(result.artifacts, undefined);
    }
    assert.equal(downloads, before);
    assert.equal((await files.listByUser('alice')).length, count);
    modes = ['application/not-supported'];
    assert.equal((await call()).result.errorCode, 'TARGET_INCOMPATIBLE');
  });
});
