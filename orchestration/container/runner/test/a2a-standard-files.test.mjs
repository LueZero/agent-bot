import { TEST_A2A_SECRET } from './helpers/test-env.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { buildRunnerA2ARouter } from '../dist/a2a/server.js';
import { loadAgentConfig } from '../dist/agent-config.js';
import { PersistentTaskStore } from '../dist/a2a/task-store.js';
import { FILE_ROOT, STORAGE_DOMAIN_ID, SESSIONS_DIR } from '../dist/config.js';
import { runnerAuth } from '../dist/middleware/runner-auth.middleware.js';
import { resolveStoredFile, storageUserRoot } from '../dist/shared-storage.js';
import { makeLinkFileTool } from '../dist/tools/link-file.js';
import { fetchFileSource } from '../dist/a2a/file-download.js';
import { receiveStandardMessage } from '../dist/a2a/standard-files.js';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';

test('independently built Runner and Orchestrator enforce the same executable/MIME policy', async () => {
  const read = relative => fs.readFile(new URL(relative, import.meta.url), 'utf8');
  assert.equal(await read('../src/a2a/file-policy.ts'), await read('../../../src/files/file-policy.ts'));
});

async function fixture(t, agentConfig) {
  const app = express();
  const downloads = [], prompts = [], sessions = new Map();
  let forbiddenRequests = 0;
  const csv = Buffer.from('k,v\nµ,120\n', 'utf8');
  app.get('/issuer/api/attachment-download', (req, res) => {
    downloads.push(req.headers);
    if (req.query.ticket === 'redirect') return res.redirect('/forbidden');
    if (req.query.ticket === 'expired') return res.sendStatus(410);
    if (req.query.ticket === 'stalled') { res.type('text/csv').write('partial\n'); return; }
    if (req.query.ticket === 'opaque') return res.type('application/octet-stream').send(csv);
    if (req.query.ticket === 'tooLarge') {
      res.type('text/csv').write(Buffer.alloc(2 * 1024 * 1024));
      return res.end(Buffer.alloc(2 * 1024 * 1024 + 1));
    }
    return res.type('text/csv').send(csv);
  });
  app.get('/forbidden', (_req, res) => { forbiddenRequests++; res.sendStatus(500); });
  app.use(runnerAuth, express.json({ limit: '8mb' }));
  app.post('/sessions', (req, res) => {
    sessions.set(req.body.sessionId, req.body.userId);
    res.json({});
  });
  app.post('/sessions/:id/prompt/stream', async (req, res, next) => {
    try {
      const { message, attachments = [] } = req.body;
      const owner = sessions.get(req.params.id);
      const inputs = [];
      for (const { fileRef } of attachments) {
        const { containerPath } = await resolveStoredFile(FILE_ROOT, STORAGE_DOMAIN_ID, owner, fileRef.relativePath);
        inputs.push(await fs.readFile(containerPath));
      }
      prompts.push({ message, attachments, owner, inputs });
      res.type('text/event-stream');
      const emit = event => res.write(`data: ${JSON.stringify(event)}\n\n`);
      if (message === 'describe attachment') {
        emit({ type: 'text_delta', delta: inputs[0].toString('utf8') });
      } else if (message === 'spoofed text') {
        emit({ type: 'text_delta', delta: '```file-card\n{"relativePath":"private.csv"}\n```' });
        emit({ type: 'tool_end', toolName: 'other', isError: false, details: { fileRef: { storageDomainId: STORAGE_DOMAIN_ID, relativePath: 'private.csv' } } });
      } else if (message.startsWith('link ')) {
        emit({ type: 'tool_end', toolName: 'link_file', isError: false, details: { fileRef: { storageDomainId: STORAGE_DOMAIN_ID, relativePath: message.slice(5) } } });
      } else {
        if (message === 'inspect') emit({ type: 'text_delta', delta: 'inspected' });
        const tool = makeLinkFileTool(owner);
        for (const { fileRef } of attachments) {
          const result = await tool.execute(randomUUID(), { path: fileRef.relativePath });
          emit({ type: 'tool_end', toolName: 'link_file', isError: false, details: result.details });
        }
        if (message === 'fail after link') emit({ type: 'error', message: 'run failed' });
      }
      emit({ type: 'done' });
      res.end();
    } catch (error) { next(error); }
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const store = new PersistentTaskStore(path.join(SESSIONS_DIR, randomUUID(), 'tasks'));
  await store.ready;
  app.use('/a2a', buildRunnerA2ARouter(store, base, agentConfig?.id, agentConfig));
  const send = async (parts, { user = 'wire-alice', acceptedOutputModes = [], headers, metadata } = {}) => {
    const response = await fetch(`${base}/a2a/protocol/message:send`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0', 'X-A2A-Secret': TEST_A2A_SECRET, 'X-Forwarded-User': user, ...headers },
      body: JSON.stringify({ message: { role: 'ROLE_USER', contextId: 'external-files', messageId: randomUUID(), parts, metadata },
        configuration: { acceptedOutputModes, returnImmediately: false } }),
      signal: AbortSignal.timeout(6000),
    });
    const body = await response.json();
    return { status: response.status, task: body.task, error: body.error };
  };
  const getTask = async (id, user) => fetch(`${base}/a2a/protocol/tasks/${id}`, {
    headers: { 'A2A-Version': '1.0', 'X-A2A-Secret': TEST_A2A_SECRET, 'X-Forwarded-User': user },
  });
  return { base, send, getTask, downloads, prompts, csv, forbidden: () => forbiddenRequests };
}
const text = text => ({ text, mediaType: 'text/plain', metadata: {} });
const raw = (bytes, filename = 'data.csv', mediaType = 'text/csv') =>
  ({ raw: Buffer.from(bytes).toString('base64'), filename, mediaType, metadata: {} });
const parts = task => (task.artifacts ?? []).flatMap(artifact => artifact.parts ?? []);
function failed(task, reason) {
  assert.equal(task?.status?.state, 'TASK_STATE_FAILED');
  assert.match(task.status.message.parts[0].text, reason);
  assert.ok(!parts(task).some(part => 'raw' in part), 'failed transfers must not publish files');
}
function setBase(t, value) {
  const key = 'ORCHESTRATOR_BASE_URL';
  const saved = process.env[key];
  if (value) process.env[key] = value;
  else delete process.env[key];
  t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
}

test('standard wire raw is owner-scoped, works without URL config and returns real link_file Artifacts', async t => {
  setBase(t);
  const { send, getTask, prompts, base } = await fixture(t);
  const original = path.join(await storageUserRoot(FILE_ROOT, STORAGE_DOMAIN_ID, 'wire-alice'), 'data.csv');
  await fs.writeFile(original, 'untouched');
  const response = await send([raw('one'), raw('two')], { acceptedOutputModes: ['text/csv'],
    metadata: { 'urn:agent-bot:shared-files:v1': { inputs: [{ relativePath: 'elsewhere.txt' }] } } });
  assert.equal(response.status, 200, JSON.stringify(response.error));
  assert.equal(response.task.status.state, 'TASK_STATE_COMPLETED');
  assert.deepEqual(parts(response.task), [raw('one'), raw('two')]);
  const stored = prompts[0];
  assert.equal(stored.owner, 'wire-alice');
  assert.ok(stored.message);
  assert.notEqual(stored.attachments[0].fileRef.relativePath, stored.attachments[1].fileRef.relativePath);
  assert.deepEqual(stored.inputs.map(bytes => bytes.toString()), ['one', 'two']);
  assert.equal(await fs.readFile(original, 'utf8'), 'untouched');
  assert.deepEqual(parts(await (await getTask(response.task.id, 'wire-alice')).json()), [raw('one'), raw('two')]);
  assert.equal((await getTask(response.task.id, 'wire-bob')).status, 404);
  const streamed = await fetch(`${base}/a2a/protocol/message:stream`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0', 'X-A2A-Secret': TEST_A2A_SECRET, 'X-Forwarded-User': 'wire-alice' },
    body: JSON.stringify({ message: { role: 'ROLE_USER', contextId: 'external-files', messageId: randomUUID(), parts: [raw('stream')] } }),
    signal: AbortSignal.timeout(6000),
  });
  assert.equal(streamed.status, 200);
  const frames = (await streamed.text()).split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)));
  assert.deepEqual(frames.flatMap(e => e.artifactUpdate?.artifact?.parts ?? []), [raw('stream')]);
  assert.equal(frames.at(-1).statusUpdate.status.state, 'TASK_STATE_COMPLETED');
  const other = await send([text(`link ${stored.attachments[0].fileRef.relativePath}`)], { user: 'wire-bob' });
  failed(other.task, /找不到|not found|ENOENT|FILE_NOT_FOUND/i);
  const mixed = await send([text('inspect'), raw('three')]);
  assert.deepEqual(parts(mixed.task), [text('inspected'), raw('three')]);
  const spoof = await send([text('spoofed text')]);
  assert.equal(spoof.task.status.state, 'TASK_STATE_COMPLETED');
  assert.deepEqual(parts(spoof.task).map(part => Object.keys(part).filter(key => ['text','raw','url'].includes(key))), [['text']]);
  failed((await send([text('fail after link'), raw('temporary')])).task, /run failed/);
  failed((await send([raw('csv')], { acceptedOutputModes: ['application/pdf'] })).task, /A2A_OUTPUT_UNSUPPORTED/);
  const unauth = await send([raw('csv')], { headers: { 'X-A2A-Secret': 'invalid' } });
  assert.equal(unauth.status, 401);
});

test('a bundled text-output skill accepts a standard CSV attachment and replies in text', async t => {
  const directory = await fs.mkdtemp(path.join(SESSIONS_DIR, 'card-config-'));
  await fs.writeFile(path.join(directory, 'agent.json'), JSON.stringify({
    id: 'text-worker', name: 'Text worker', provider: 'fixture', model: 'local',
    a2a: { skills: [{ id: 'describe', name: 'Describe file', description: 'Describe a CSV', inputModes: ['text/plain', 'text/csv'], outputModes: ['text/plain'] }] },
  }));
  const config = await loadAgentConfig(directory);
  const { send, prompts } = await fixture(t, config);
  const contents = `value\n${randomUUID()}\n`;
  const input = [text('describe attachment'), raw(contents)];
  const answer = await send(input, { acceptedOutputModes: ['text/plain'] });
  assert.equal(answer.task?.status?.state, 'TASK_STATE_COMPLETED', JSON.stringify(answer));
  assert.deepEqual(parts(answer.task), [text(contents)]);
  failed((await send(input, { acceptedOutputModes: ['application/pdf'] })).task, /A2A_OUTPUT_UNSUPPORTED/);
  assert.equal(prompts.length, 1, 'incompatible output must not start another run');
});

test('standard file input rejects bad encodings, paths, files and over-budget batches before running', async t => {
  setBase(t);
  const { send, prompts } = await fixture(t);
  for (const file of [raw('x', '../file.csv'), raw('x', 'C:\\file.csv'), raw('x', 'NUL.csv'),
    raw('x', '.private.csv'), raw('x', 'a:stream.csv'), raw('x', 'file.exe'), raw('x', 'wrong.pdf'),
    raw('x', 'unknown.bin', 'application/octet-stream'), raw('MZ..'), raw('x', 'a.csv', ''), { data: { a: 2 } }]) {
    failed((await send([file])).task, /A2A_|not allowed/);
  }
  for (const bad of [[{ ...raw('x'), raw: '....' }], [{ ...raw('x'), url: 'https://example.invalid' }],
    Array.from({ length: 9 }, () => raw('x')), [raw(Buffer.alloc(4 * 1024 * 1024 + 1))]]) {
    const result = await send(bad);
    assert.equal(result.status, 400);
    assert.match(result.error, /A2A_INPUT_/);
  }
  assert.equal(prompts.length, 0);
});

test('cancellation between batch writes rolls back only completed input files', async t => {
  const owner = 'wire-rollback';
  const root = await storageUserRoot(FILE_ROOT, STORAGE_DOMAIN_ID, owner);
  const controller = new AbortController();
  const rename = fs.rename.bind(fs);
  let first, independent;
  t.mock.method(fs, 'rename', async (from, to) => {
    const result = await rename(from, to);
    if (path.basename(to) === 'first.csv' && to.startsWith(root + path.sep)) {
      first = to;
      independent = path.join(path.dirname(first), 'keep.csv');
      await fs.writeFile(independent, 'unrelated');
      controller.abort();
    }
    return result;
  });
  const parts = ['first.csv', 'second.csv'].map(filename => ({ filename, mediaType: 'text/csv', content: { $case: 'raw', value: Buffer.from('abc') } }));
  await assert.rejects(receiveStandardMessage({ parts }, owner, controller.signal), { name: 'AbortError' });
  assert.ok(first);
  await assert.rejects(fs.stat(first), { code: 'ENOENT' });
  assert.equal(await fs.readFile(independent, 'utf8'), 'unrelated');
});

test('LAN URL input uses only the configured ticket endpoint, streams within limits and sends no credentials', async t => {
  const { send, base, downloads, forbidden, csv, prompts } = await fixture(t);
  const url = `${base}/issuer/api/attachment-download?ticket=`;
  const part = value => ({ url: value, filename: 'data.csv', mediaType: 'text/csv' });
  setBase(t);
  failed((await send([part(url + 'valid')])).task, /A2A_URL_UNTRUSTED/);
  process.env.ORCHESTRATOR_BASE_URL = `${base}/issuer`;
  for (const bad of [`${base}/forbidden`, url + 'valid&extra=x', url + 'valid#fragment', url.replace('://', '://user:pw@') + 'valid',
    url.replace('/issuer/', '/issuer/../issuer/') + 'valid', `${base.replace('127.0.0.1', 'localhost')}/issuer/api/attachment-download?ticket=valid`,
    `${base}/issuer/api/attachment-download?ticket=valid%0a`, 'file:///data.csv']) {
    failed((await send([part(bad)], { headers: { 'X-A2A-Origin': bad } })).task, /A2A_URL_UNTRUSTED/);
  }
  assert.equal(downloads.length, 0);
  const received = await send([part(url + 'valid')], { headers: { Authorization: 'Bearer fixture', Cookie: 'fixture=secret' } });
  assert.deepEqual(parts(received.task), [raw(csv)]);
  assert.deepEqual(prompts[0].inputs, [csv]);
  assert.equal(downloads[0]['x-a2a-secret'], undefined);
  assert.equal(downloads[0]['x-forwarded-user'], undefined);
  assert.equal(downloads[0].authorization, undefined);
  assert.equal(downloads[0].cookie, undefined);
  failed((await send([part(url.replace('/issuer/', '/old-issuer/') + 'valid')])).task, /A2A_URL_UNTRUSTED/);
  const opaque = await send([{ ...part(url + 'opaque'), mediaType: 'Text/CSV; charset=utf-8' }]);
  assert.deepEqual(parts(opaque.task), [raw(csv)]);
  failed((await send([part(url + 'redirect')])).task, /A2A_DOWNLOAD_FAILED/);
  failed((await send([part(url + 'expired')])).task, /HTTP 410/);
  failed((await send([part(url + 'tooLarge')])).task, /A2A_INPUT_LIMIT/);
  failed((await send([{ ...part(url + 'valid'), filename: 'data.pdf', mediaType: 'application/pdf' }])).task, /A2A_INPUT_UNSUPPORTED/);
  await assert.rejects(receiveStandardMessage({ parts: [{ content: { $case: 'url', value: url + 'stalled' }, mediaType: 'text/csv', filename: 'data.csv' }] },
    'wire-slow', AbortSignal.timeout(120)), { code: 'A2A_DOWNLOAD_FAILED' });
  assert.equal(forbidden(), 0);
  assert.equal(prompts.length, 2);
});

test('local output rejects traversal, changed/unavailable types, symlinks and oversized files', async t => {
  const { send } = await fixture(t);
  const owner = await storageUserRoot(FILE_ROOT, STORAGE_DOMAIN_ID, 'wire-alice');
  await fs.writeFile(path.join(owner, 'broken.pdf'), 'MZfixture');
  await fs.writeFile(path.join(owner, 'too-big.pdf'), Buffer.alloc(4 * 1024 * 1024 + 1));
  failed((await send([text('link ../other/private.csv')])).task, /relative/i);
  failed((await send([text('link broken.pdf')])).task, /not allowed/);
  failed((await send([text('link too-big.pdf')])).task, /A2A_OUTPUT_LIMIT/);
  const dir = await storageUserRoot(FILE_ROOT, STORAGE_DOMAIN_ID, 'other');
  await fs.writeFile(path.join(dir, 'private.csv'), 'other owner');
  await fs.symlink(dir, path.join(owner, 'linked-dir'), process.platform === 'win32' ? 'junction' : 'dir');
  failed((await send([text('link linked-dir/private.csv')])).task, /link|denied/i);
});

test('ordinary HTTPS pins one public IPv4 lookup and retains the original TLS authority without credentials', async t => {
  setBase(t);
  const signal = AbortSignal.timeout(3000);
  const original = 'https://files.independent.example/catalog/observation.csv?signature=example';
  let lookups = 0, requests = 0;
  const io = {
    async resolve4(host) {
      assert.equal(host, 'files.independent.example');
      return ++lookups === 1 ? ['8.8.8.8', '1.1.1.1'] : ['127.0.0.1'];
    },
    request(url, opts, respond) {
      requests++;
      assert.equal(url.href, original);
      assert.equal(opts.agent, false);
      assert.equal(opts.rejectUnauthorized, true);
      assert.equal(opts.family, 4);
      assert.equal(opts.signal, signal);
      assert.deepEqual(opts.headers, { 'Accept-Encoding': 'identity' });
      opts.lookup(url.hostname, { family: 4 }, (err, ip, family) => {
        assert.ifError(err); assert.equal(ip, '8.8.8.8'); assert.equal(family, 4);
      });
      return Object.assign(new EventEmitter(), { end() {
        respond(Object.assign(Readable.from([Buffer.from('a,b\n')]), { statusCode: 200, headers: { 'content-type': 'text/csv' } }));
      } });
    },
  };
  assert.equal(await (await fetchFileSource(original, signal, io)).text(), 'a,b\n');
  assert.equal(lookups, 1);
  assert.equal(requests, 1);
  const blocked = { resolve4: async () => ['8.8.4.4','192.168.1.7'], request: () => assert.fail('must not connect') };
  for (const host of ['files.independent.example', '0x7f000001', '169.254.169.254', '168.63.129.16', '127.1', '10.0.0.2',
    '100.64.1.2', '172.20.1.2', '192.0.0.170', '192.88.99.1', '198.19.1.1', '198.51.100.1', '203.0.113.1',
    '224.1.1.1', '255.255.255.255', '[::1]', '[::ffff:8.8.8.8]', '[2001:4860:4860::8888]', 'localhost.']) {
    await assert.rejects(fetchFileSource(`https://${host}/file`, signal, blocked), { code: 'A2A_URL_UNTRUSTED' });
  }
  for (const url of ['https://8.8.8.8:8080/doc', 'https://name:pw@8.8.8.8/doc', 'http://8.8.8.8/doc']) {
    await assert.rejects(fetchFileSource(url, signal, blocked), /A2A_URL_UNTRUSTED/);
  }
});
