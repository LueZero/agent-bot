import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import express from 'express';
import { FileService } from '../src/files/file-service.ts';
import { DOWNLOAD_PATH, ExternalDownloads } from '../src/files/external-download.ts';
import { buildFilesRouter } from '../src/routes/files.ts';
import { receiveArtifacts } from '../src/orchestrator/delegation-artifacts.ts';
import { initializeStorageRoot, assertStorageRoot, storageUserRoot, resolveStoragePath, relativeFilePath,
  issueStorageGrant, verifyStorageGrant, fileIdForPath, pathForFileId, safeUserId } from '../src/files/shared-storage.ts';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shared-files-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await initializeStorageRoot(root, 'shared-main');
  return { root, files: new FileService(root) };
}
test('storage is explicitly provisioned and a missing share is never recreated', async t => {
  const { root } = await fixture(t);
  const absent = path.join(root, 'absent');
  await assert.rejects(assertStorageRoot(absent, 'shared-main'), { code: 'STORAGE_UNAVAILABLE' });
  await assert.rejects(fs.stat(absent), { code: 'ENOENT' });
  await assert.rejects(assertStorageRoot(root, 'another-share'), { code: 'STORAGE_UNAVAILABLE' });
  await fs.unlink(path.join(root, '.agent-storage.json'));
  await assert.rejects(storageUserRoot(root, 'shared-main', 'u1'), { code: 'STORAGE_UNAVAILABLE' });
  await assert.rejects(fs.stat(path.join(root, 'u1')), { code: 'ENOENT' });
});

test('attachment publishing reuses the configured host and persists a local key without requiring a secret', async t => {
  const { root, files } = await fixture(t);
  const record = await files.saveFile({ uploadedBy: 'alice', originalName: 'report.txt', buffer: Buffer.from('known attachment') });
  const sessionRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'attachment-key-test-'));
  t.after(() => fs.rm(sessionRoot, { recursive: true, force: true }));
  const create = () => new ExternalDownloads(files, sessionRoot, 'https://gateway.example.test/orchestration/');
  const keyPath = path.join(sessionRoot, '.attachment-url-key');
  for (const base of ['http://localhost:19000', 'http://127.0.0.1:19000', 'http://[::1]:19000']) {
    assert.equal(new ExternalDownloads(files, sessionRoot, base).enabled, false);
  }
  await assert.rejects(fs.stat(keyPath), { code: 'ENOENT' });
  const first = create();
  const { url } = await first.issue(record, Date.now() + 60_000);
  const link = new URL(url);
  assert.equal(link.origin + link.pathname, `https://gateway.example.test/orchestration${DOWNLOAD_PATH}`);
  assert.equal((await create().redeem(link.searchParams.get('ticket'))).buffer.toString(), 'known attachment');
  const grant = first.toolGrant('alice', record.fileId, Date.now() + 60_000);
  const issued = await first.issueForTool('alice', record.fileId, grant);
  assert.equal((await first.redeem(new URL(issued.url).searchParams.get('ticket'))).buffer.toString(), 'known attachment');
  for (const [owner, id, proof] of [
    ['bob', record.fileId, grant], ['alice', fileIdForPath('different.txt'), grant], ['alice', record.fileId, undefined],
    ['alice', record.fileId, first.toolGrant('alice', record.fileId, Date.now() - 1)],
  ]) await assert.rejects(first.issueForTool(owner, id, proof), { code: 'TOOL_ATTACHMENT_DENIED' });
  await assert.rejects(fs.stat(path.join(root, '.attachment-url-key')), { code: 'ENOENT' });
  if (process.platform !== 'win32') assert.equal((await fs.stat(keyPath)).mode & 0o777, 0o600);
  await fs.writeFile(keyPath, 'invalid key');
  assert.throws(create, /Stored attachment URL key is invalid/);
});

test('user roots accept equivalent storage paths with different trailing separators', async t => {
  const { root } = await fixture(t);
  const user = await storageUserRoot(root, 'shared-main', 'u1');
  const realpath = fs.realpath;
  const realRoot = await realpath(root);
  const realUser = await realpath(user);
  const resolve = t.mock.method(fs, 'realpath', async input => {
    if (input === root) return realRoot + path.sep;
    return realpath(input);
  });
  assert.equal(await storageUserRoot(root, 'shared-main', 'u1'), realUser);
  resolve.mock.mockImplementation(async input => input === user
    ? path.join(path.dirname(realRoot), 'different-share', 'u1')
    : realpath(input));
  await assert.rejects(storageUserRoot(root, 'shared-main', 'u1'), { code: 'ACCESS_DENIED' });
});

test('workspace directory listing and moves include empty folders and remain inside the owner root',async t=>{
  const {root,files}=await fixture(t);
  await files.createDirectory('empty','u1');
  assert.ok((await files.listDirectory('','u1')).some(entry=>entry.name==='empty'&&entry.isDirectory));
  await files.saveFile({uploadedBy:'u1',originalName:'report.txt',relativePath:'empty/report.txt',buffer:Buffer.from('report')});
  await files.movePath('empty','renamed','u1');
  assert.equal((await files.listByUser('u1'))[0].relativePath,'renamed/report.txt');
  assert.deepEqual(await files.listDirectory('','u2'),[]);
  for(const target of ['../u2/stolen','/outside','C:\\outside'])await assert.rejects(files.movePath('renamed',target,'u1'));
  await assert.rejects(files.movePath('renamed','renamed/child','u1'));
  assert.equal((await fs.readFile(path.join(await files.userRoot('u1'),'renamed','report.txt'),'utf8')),'report');
  assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));
});
test('uploads and direct Agent output are visible across nodes without an index or copies', async t => {
  const { root, files } = await fixture(t);
  const peer = new FileService(root);
  const upload = await files.saveFile({ uploadedBy: 'u1', originalName: '資料.csv', buffer: Buffer.from('a,b\n1,2') });
  assert.equal(upload.relativePath, '資料.csv');
  assert.deepEqual((await peer.readFile(upload.fileId, 'u1')).buffer, Buffer.from('a,b\n1,2'));
  const user = await storageUserRoot(root, 'shared-main', 'u1');
  await fs.mkdir(path.join(user, 'reports'));
  await fs.writeFile(path.join(user, 'reports', 'result.txt'), 'agent result');
  assert.deepEqual(new Set((await files.listByUser('u1')).map(f => f.relativePath)), new Set(['資料.csv', 'reports/result.txt']));
  const artifacts = await receiveArtifacts(peer, { forwardedUserId: 'u1', storageBinding: { storageDomainId: 'shared-main', storageUserId: 'u1' } }, 'http://127.0.0.1:1', ['reports/result.txt'], undefined, new AbortController().signal);
  assert.equal(artifacts[0].sourcePath, 'reports/result.txt');
  assert.equal(await files.releaseSessions(() => false), 0);
  assert.equal((await peer.listByUser('u1')).length, 2);
  assert.deepEqual(await fs.readdir(root), ['.agent-storage.json', 'u1']);
  assert.deepEqual((await fs.readdir(user)).sort(), ['reports', '資料.csv'].sort());
  await assert.rejects(files.readFile(upload.fileId, 'u2'), { code: 'FILE_NOT_FOUND', status: 404 });
});
test('uploads reject collisions, validate paths, and never follow source or user links', async t => {
  const { root, files } = await fixture(t);
  const save = () => files.saveFile({ uploadedBy: 'u1', originalName: 'same.txt', buffer: Buffer.from('original') });
  const attempts = await Promise.allSettled([save(), save()]);
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter(r => r.status === 'rejected')[0].reason.code, 'FILE_CONFLICT');
  for (const invalid of ['../x', '/x', 'C:\\x', '..\\x', 'a/../b', 'a//b', 'a/.. /b', 'a:b']) assert.throws(() => relativeFilePath(invalid));
  const user = await storageUserRoot(root, 'shared-main', 'u1');
  const other = await storageUserRoot(root, 'shared-main', 'u2');
  await fs.writeFile(path.join(other, 'private.txt'), 'private');
  try { await fs.symlink(other, path.join(user, 'linked'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (e) { if (e.code === 'EPERM') { t.diagnostic('Host forbids creating links; lexical path checks passed'); return; } throw e; }
  await assert.rejects(resolveStoragePath(root, 'shared-main', 'u1', 'linked/private.txt'), { code: 'ACCESS_DENIED' });
  await assert.rejects(files.saveFile({ uploadedBy: 'u1', originalName: 'x', relativePath: 'linked/new.txt', buffer: Buffer.from('x') }), { code: 'ACCESS_DENIED' });
  assert.equal(safeUserId('a@b') === safeUserId('a_b'), false);
  assert.notEqual(safeUserId('Alice').toLowerCase(), safeUserId('alice').toLowerCase());
  assert.notEqual(safeUserId('CON'), 'CON');
});
test('references and signed storage grants bind domain, identity, context and target', () => {
  const binding = { storageDomainId: 'shared-main', storageUserId: 'user@example.com' };
  const token = issueStorageGrant(binding, 'ctx', 'worker', 'https://origin.example', Date.now() + 60_000, 'secret');
  assert.deepEqual(verifyStorageGrant(token, 'ctx', 'worker', 'shared-main', 'secret'), binding);
  for (const args of [['other', 'worker', 'shared-main', 'secret'], ['ctx', 'other', 'shared-main', 'secret'], ['ctx', 'worker', 'other', 'secret'], ['ctx', 'worker', 'shared-main', 'bad']]) assert.throws(() => verifyStorageGrant(token, ...args), { code: 'STORAGE_GRANT_INVALID' });
  const id = fileIdForPath('報告/result.pdf', 'shared-main');
  assert.equal(pathForFileId(id, 'shared-main'), '報告/result.pdf');
  assert.throws(() => pathForFileId(id, 'other'), { code: 'STORAGE_DOMAIN_MISMATCH' });
});
test('file APIs upload, list direct Agent output, download without a Session and enforce ownership', async t => {
  const { root, files } = await fixture(t);
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.auth = { userId: req.get('x-test-user') ?? 'u-api', roles: ['user'] }; next(); });
  app.use('/api/files', buildFilesRouter(files));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = 'http://127.0.0.1:' + server.address().port;
  const form = new FormData(); form.append('file', new Blob(['uploaded']), 'input.txt');
  const uploaded = await fetch(base + '/api/files/upload', { method: 'POST', body: form });
  assert.equal(uploaded.status, 201);
  const record = await uploaded.json();
  assert.deepEqual(record.fileRef, { storageDomainId: 'shared-main', relativePath: 'input.txt' });
  const user = await storageUserRoot(root, 'shared-main', 'u-api');
  await fs.writeFile(path.join(user, 'report.txt'), 'generated');
  const listing = await (await fetch(base + '/api/files')).json();
  assert.equal(listing.length, 2);
  const report = listing.find(f => f.relativePath === 'report.txt');
  const result = await fetch(base + '/api/files/' + report.fileId);
  assert.equal(result.status, 200); assert.equal(await result.text(), 'generated');
  assert.match(result.headers.get('content-disposition'), /attachment/);
  assert.equal((await fetch(base + '/api/files/' + report.fileId, { headers: { 'x-test-user': 'other' } })).status, 404);
  const rename = await fetch(base + '/api/files/' + report.fileId, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ relativePath: 'renamed.txt' }) });
  assert.equal(rename.status, 200);
  assert.equal((await files.listByUser('u-api')).some(f => f.relativePath === 'renamed.txt'), true);
});

test('readiness checks never create a missing mount root', async t => {
  const { root } = await fixture(t);
  const { storageProbe } = await import('../src/utils/storage-probe.ts');
  const missing = path.join(root, 'missing-share');
  assert.equal(await storageProbe([missing], 0, [missing])(), false);
  await assert.rejects(fs.stat(missing), { code: 'ENOENT' });
});
