import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import express from 'express';
import { AgentCard, Message, Task, StreamResponse } from '@a2a-js/sdk';
import { restHandler, UserBuilder } from '@a2a-js/sdk/server/express';

async function serve(app, t) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('one coordinator selects an independent Card and serves a multi-turn conversation over the Web API', { timeout: 30_000 }, async t => {
  const central = express(), peer = express();
  const base = await serve(central, t), remote = await serve(peer, t);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-standard-chat-'));
  const config = {
    FILE_ROOT: path.join(root, 'files'), SESSION_ROOT: path.join(root, 'sessions'), LOGS_DIR: path.join(root, 'logs'),
    ORCHESTRATOR_BASE_URL: base.replace('127.0.0.1', 'chat.test'), A2A_SHARED_SECRET: 'chat-fixture',
    STORAGE_DOMAIN_ID: 'test-storage', EXECUTION_POLICY_FILE: fileURLToPath(new URL('../agents/runtime-policy.json', import.meta.url)),
  };
  const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  Object.assign(process.env, config);
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const [{ SessionStore }, { buildSessionsRouter, reconcileRuns }, { buildMessagesRouter }, { FileService }, { initializeStorageRoot },
    { externalDownloadRouter, DOWNLOAD_PATH }, { buildFilesRouter }, { authMiddleware }] = await Promise.all([
    import('../src/session/session-store.ts'), import('../src/routes/sessions.ts'), import('../src/routes/messages.ts'),
    import('../src/files/file-service.ts'), import('../src/files/shared-storage.ts'), import('../src/files/external-download.ts'),
    import('../src/routes/files.ts'), import('../src/middleware/auth.ts'),
  ]);
  const store = new SessionStore();
  await store.init();
  await initializeStorageRoot(config.FILE_ROOT, config.STORAGE_DOMAIN_ID);
  const files = new FileService();
  await files.ready;
  central._agentRegistry = { get: id => ({ id, a2a: { cardUrl: remote + '/card', ...(id === 'trusted' ? {} : { auth: 'none' }) } }) };
  central.use(express.json());
  central.use(DOWNLOAD_PATH, externalDownloadRouter(files.downloads));
  central.use('/api/files', authMiddleware, buildFilesRouter(files));
  central.use('/api/sessions', authMiddleware, buildSessionsRouter(store, files));
  central.use('/api/messages', authMiddleware, buildMessagesRouter(store, files));
  let streaming = false;
  const card = () => AgentCard.fromJSON({ name: 'External', version: '1', capabilities: { streaming },
    defaultInputModes: ['text/plain', 'text/csv'], defaultOutputModes: ['text/plain', 'text/csv'],
    supportedInterfaces: [{ url: remote + '/protocol', protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }] });
  const received = [], calls = [];
  peer.use(express.json(), (req, res, next) => {
    calls.push({ method: req.method, headers: req.headers, url: req.path });
    next();
  });
  peer.get('/card', (_req, res) => res.json(AgentCard.toJSON(card())));
  let enter, resume;
  const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { resume = resolve; });
  const input = 'name,number\nalice,17\n';
  const task = (state, extras = {}) => Task.fromJSON({ id: 'peer-task', contextId: 'peer-context',
    status: { state: `TASK_STATE_${state}` }, ...extras });
  peer.use('/protocol', restHandler({ userBuilder: UserBuilder.noAuthentication, requestHandler: {
    getAgentCard: async () => card(),
    async sendMessage(request) {
      const { message } = request;
      received.push(message);
      if (message.parts[0].content.value === 'Separate conversation') {
        assert.equal(message.contextId, '');
        assert.equal(message.taskId, '');
        return Message.fromJSON({ messageId: 'reply-b', role: 'ROLE_AGENT', contextId: 'context-b', parts: [{ text: 'Independent reply' }] });
      }
      if (message.parts[0].content.value === 'Read my file') {
        assert.equal(message.contextId, '');
        assert.equal(message.taskId, '');
        assert.equal(message.parts[1].content.$case, 'url');
        const url = new URL(message.parts[1].content.value);
        assert.equal(url.origin, config.ORCHESTRATOR_BASE_URL);
        assert.equal(url.pathname, DOWNLOAD_PATH);
        const downloaded = await new Promise((resolve, reject) => http.get(url, {
          family: 4, lookup: (hostname, _, cb) => { assert.equal(hostname, 'chat.test'); cb(null, '127.0.0.1', 4); },
        }, resolve).once('error', reject));
        assert.equal(downloaded.statusCode, 200);
        const chunks = [];
        for await (const chunk of downloaded) chunks.push(chunk);
        assert.equal(Buffer.concat(chunks).toString(), input);
        return task('INPUT_REQUIRED', { status: { state: 'TASK_STATE_INPUT_REQUIRED', message: { role: 'ROLE_AGENT', parts: [{ text: 'Which column?' }] } } });
      }
      if (message.parts[0].content.value === 'Ask for a detail') {
        assert.equal(message.contextId, 'peer-context');
        assert.equal(message.taskId, '');
        return task('INPUT_REQUIRED', { id: 'later-task' });
      }
      if (message.parts[0].content.value === 'number') {
        assert.equal(message.contextId, 'peer-context');
        assert.equal(message.taskId, 'peer-task');
        return task('WORKING');
      }
      assert.equal(message.contextId, 'peer-context');
      assert.equal(message.taskId, '');
      return Message.fromJSON({ messageId: 'response', role: 'ROLE_AGENT', contextId: 'peer-context', parts: [{ text: 'All done.' }] });
    },
    async getTask(query) {
      assert.equal(query.id, 'peer-task');
      return task('COMPLETED', { artifacts: [{ artifactId: 'answer', parts: [{ text: 'Here is the column.' },
        { raw: Buffer.from('number\n17\n').toString('base64'), filename: 'result.csv', mediaType: 'text/csv' }] }] });
    },
    async *sendMessageStream({ message }) {
      assert.equal(message.contextId, 'peer-context');
      assert.equal(message.taskId, '', 'do not reuse an input-required Task that an interrupted turn may have consumed');
      received.push(message);
      enter();
      await gate;
      yield StreamResponse.fromJSON({ message: { messageId: 'streamed', role: 'ROLE_AGENT', parts: [{ text: 'Streaming reply' }] } });
    },
  } }));
  const api = (suffix, body, user = 'alice', method, extra = {}) => fetch(base + '/api' + suffix, {
    method: method ?? (body === undefined ? 'GET' : 'POST'), headers: {
      'X-A2A-Secret': config.A2A_SHARED_SECRET, 'X-Forwarded-User': user, 'content-type': 'application/json', ...extra,
    }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const events = async response => (await response.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  const create = async (user = 'alice', agentId = 'external') => {
    const r = await api('/sessions', { agentId }, user);
    assert.equal(r.status, 201);
    return (await r.json()).sessionId;
  };
  const id = await create();
  const send = (runId, message, extra = {}) => api('/messages/send', { sessionId: id, runId, message, ...extra });
  const runtime = async () => (await api(`/sessions/${id}/runtime?agentId=external`)).json();
  assert.deepEqual((await runtime()).controls, { prompt: true, compact: false, abort: false, steer: false, followUp: false, recall: false });
  const file = await files.saveFile({ uploadedBy: 'alice', buffer: Buffer.from(input), originalName: 'input.csv' });
  const first = await events(await send('first', 'Read my file', { fileRefs: [file.fileRef] }));
  assert.deepEqual(first.map(e => e.type), ['session_start', 'text_delta', 'done'], JSON.stringify(first));
  assert.equal(first[1].delta, 'Which column?');
  const second = await events(await send('second', 'number'));
  assert.equal(second.at(-1).type, 'done', JSON.stringify(second));
  const output = JSON.parse(/```file-card\n(.+)\n```/.exec(second[1].delta)[1]);
  assert.equal(await (await api(output.downloadPath.slice(4))).text(), 'number\n17\n');
  assert.equal((await api(output.downloadPath.slice(4), undefined, 'bob')).status, 404);
  assert.equal((await api(`/sessions/${id}/messages`, undefined, 'bob')).status, 404);
  const third = await api(`/sessions/${id}/messages`, { content: 'Thanks', runId: 'third' });
  assert.equal(third.status, 200);
  assert.deepEqual((await (await api(`/sessions/${id}/messages`)).json()).map(row => row.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
  const replay = await api('/messages/send', { sessionId: id, runId: 'second', message: 'number' }, 'alice', 'POST', { 'Last-Event-ID': '1' });
  assert.deepEqual((await events(replay)).map(e => e.type), ['done']);
  assert.equal(received.length, 3);
  for (const path of ['abort', 'compact', 'steer', 'follow-up']) assert.equal((await api(`/messages/${path}`, { sessionId: id, runId: 'first', message: 'x' })).status, 422);
  assert.equal((await api(`/sessions/${id}/runs/missing`)).status, 404);
  for (const message of received) {
    assert.deepEqual(message.metadata, {});
    assert.deepEqual(message.extensions, []);
  }
  for (const { headers } of calls) for (const key of ['authorization', 'cookie', 'x-a2a-secret', 'x-forwarded-user', 'x-a2a-origin', 'x-agent-bot-grant', 'x-delegation-capability'])
    assert.equal(headers[key], undefined);

  // Simulate process loss after dispatch but before terminal confirmation. Neither startup nor replay may send it again.
  assert.equal((await events(await send('question', 'Ask for a detail'))).at(-1).type, 'done');
  const lost = { ...await store.readRun(id, 'third'), startedAt: Date.now(), standardContext: undefined, status: 'running', finishedAt: undefined, events: [] };
  await store.recordRun(id, 'third', lost);
  assert.equal(await reconcileRuns(store, Date.now() + 1), 1);
  assert.equal((await store.readRun(id, 'third')).errorCode, 'INTERRUPTED');
  assert.equal((await events(await send('third', 'Thanks'))).at(-1).code, 'INTERRUPTED');
  assert.equal(received.length, 4);

  streaming = true;
  const client = new AbortController();
  const body = { sessionId: id, runId: 'stream', message: 'Next' };
  const firstSubscriber = await fetch(base + '/api/messages/send', { method: 'POST', body: JSON.stringify(body), signal: client.signal,
    headers: { 'content-type': 'application/json', 'X-A2A-Secret': config.A2A_SHARED_SECRET, 'X-Forwarded-User': 'alice' } });
  try {
    await entered;
    assert.equal((await runtime()).state, 'running');
    assert.equal((await events(await send('other', 'Concurrent turn'))).at(-1).code, 'SESSION_BUSY');
    client.abort();
  } finally { resume(); }
  await firstSubscriber.body.cancel().catch(() => undefined);
  const reconnected = await events(await api('/messages/send', body));
  assert.equal(reconnected.at(-1).type, 'done');
  assert.equal(reconnected.find(e => e.type === 'text_delta').delta, 'Streaming reply');
  assert.equal(received.filter(message => message.parts[0].content.value === 'Next').length, 1);
  streaming = false;
  const otherId = await create('bob');
  const other = await events(await api('/messages/send', { sessionId: otherId, runId: 'first', message: 'Separate conversation' }, 'bob'));
  assert.equal(other.at(-1).type, 'done');
  assert.equal(new Set(received.map(m => m.messageId)).size, received.length, 'member-local Run IDs must not collide on an anonymous A2A Server');
  const before = calls.length;
  assert.equal((await api(`/sessions/${id}`, undefined, 'alice', 'DELETE')).status, 200);
  assert.equal(calls.length, before, 'local deletion must not contact an independent peer');
  assert.equal((await api(`/sessions/${id}/messages`)).status, 404);
  const trustedId = await create('alice', 'trusted');
  const trusted = await events(await api('/messages/send', { sessionId: trustedId, runId: 'first', message: 'Separate conversation' }));
  assert.equal(trusted.at(-1).type, 'done');
  const { headers } = calls.at(-1);
  assert.equal(headers['x-a2a-secret'], config.A2A_SHARED_SECRET);
  assert.equal(headers['x-forwarded-user'], 'alice');
  assert.equal(headers['x-delegation-capability'], undefined);
  assert.equal(headers['x-agent-bot-grant'], undefined);
});
