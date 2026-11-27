import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';
import express from 'express';
process.env.JWT_SECRET = 'ownership-audit-jwt';
process.env.MEMBER_JWT_SECRET = 'ownership-audit-member-jwt';
const { authMiddleware } = await import('../src/middleware/auth.ts');
const { buildFilesRouter } = await import('../src/routes/files.ts');
const { FileService } = await import('../src/files/file-service.ts');
const { initializeStorageRoot } = await import('../src/files/shared-storage.ts');
function jwt(payload) { const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'); const p = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url'); return h + '.' + p + '.' + createHmac('sha256', process.env.JWT_SECRET).update(h + '.' + p).digest('base64url'); }
async function fixture(t) { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'file-owner-audit-')); await initializeStorageRoot(root, 'shared-main'); const files = new FileService(root); const app = express(); app.use(express.json()); app.use(authMiddleware); app.use('/api/files', buildFilesRouter(files)); const server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })); t.after(() => fs.rm(root, { recursive: true, force: true })); return { base: 'http://127.0.0.1:' + server.address().port, files }; }
test('real JWT file APIs keep equal filenames and forged form ownership in separate user roots', async (t) => {
    const { base, files } = await fixture(t);
    const records = [];
    for (const [id, content] of [['alice', 'ALICE-ONLY'], ['bob', 'BOB-ONLY']]) {
        const body = new FormData();
        body.append('file', new Blob([content]), 'same.txt');
        body.append('uploadedBy', id === 'alice' ? 'bob' : 'alice');
        const response = await fetch(base + '/api/files/upload', { method: 'POST', headers: { Authorization: 'Bearer ' + jwt({ sub: id }) }, body });
        assert.equal(response.status, 201);
        records.push(await response.json());
    }
    for (const [id, content] of [['alice', 'ALICE-ONLY'], ['bob', 'BOB-ONLY']]) {
        const response = await fetch(base + '/api/files/' + records[0].fileId, { headers: { Authorization: 'Bearer ' + jwt({ sub: id }), 'X-Forwarded-User': id === 'alice' ? 'bob' : 'alice' } });
        assert.equal(response.status, 200);
        assert.equal(await response.text(), content);
    }
    assert.equal((await files.listByUser('alice')).length, 1);
    assert.equal((await files.listByUser('bob')).length, 1);
    const attempt = await fetch(base + '/api/files/' + records[0].fileId, { method: 'PATCH', headers: { Authorization: 'Bearer ' + jwt({ sub: 'alice' }), 'Content-Type': 'application/json' }, body: JSON.stringify({ relativePath: '../bob/stolen.txt' }) });
    assert.equal(attempt.status, 400);
    assert.equal((await files.readFile(records[1].fileId, 'bob')).buffer.toString(), 'BOB-ONLY');
});
test('JWTs without a valid user identity are rejected instead of sharing an unknown user bucket', async (t) => {
    const { base } = await fixture(t);
    for (const payload of [{}, { userId: '' }, { sub: '' }, { userId: 42 }, { sub: '\u0000' }]) {
        const response = await fetch(base + '/api/files', { headers: { Authorization: 'Bearer ' + jwt(payload) } });
        assert.equal(response.status, 401, 'Invalid identity accepted: ' + JSON.stringify(payload));
    }
});
test('multipart UTF-8 filenames and user identities survive upload without mojibake', async t => {
    const { base, files } = await fixture(t);
    const body = new FormData();
    body.append('file', new Blob(['UTF8-CONTENT']), '上傳報告-é.txt');
    const response = await fetch(base + '/api/files/upload', { method: 'POST', headers: { Authorization: 'Bearer ' + jwt({ sub: '使用者甲' }) }, body });
    assert.equal(response.status, 201);
    const uploaded = await response.json();
    assert.equal(uploaded.relativePath, '上傳報告-é.txt');
    assert.equal(uploaded.originalName, '上傳報告-é.txt');
    assert.equal((await files.readFile(uploaded.fileId, '使用者甲')).buffer.toString(), 'UTF8-CONTENT');
});
test('RFC 5987 filename is decoded once, including valid Latin characters that resemble mojibake', async t => {
    const { base } = await fixture(t);
    const boundary = 'audit-boundary-utf8';
    const filename = 'Â£.txt';
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="fallback.txt"; filename*=UTF-8''${encodeURIComponent(filename)}\r\nContent-Type: text/plain\r\n\r\ncontent\r\n--${boundary}--\r\n`;
    const response = await fetch(base + '/api/files/upload', { method: 'POST', headers: { Authorization: 'Bearer ' + jwt({ sub: 'alice' }), 'Content-Type': 'multipart/form-data; boundary=' + boundary }, body });
    assert.equal(response.status, 201);
    assert.equal((await response.json()).originalName, filename);
});

test('oversized multipart upload returns 413 and does not save a partial file', async t => {
    const { base, files } = await fixture(t);
    const form = new FormData();
    form.append('file', new Blob([Buffer.alloc(11 * 1024 * 1024, 65)]), 'too-large.txt');
    const response = await fetch(base + '/api/files/upload', { method: 'POST', headers: { Authorization: 'Bearer ' + jwt({ sub: 'alice' }) }, body: form });
    assert.equal(response.status, 413);
    assert.equal((await response.json()).code, 'LIMIT_FILE_SIZE');
    assert.deepEqual(await files.listByUser('alice'), []);
});

test('multiple file parts are rejected without writing the first file', async t => {
    const { base, files } = await fixture(t);
    const form = new FormData();
    form.append('file', new Blob(['one']), 'one.txt');
    form.append('file', new Blob(['two']), 'two.txt');
    const response = await fetch(base + '/api/files/upload', { method: 'POST', headers: { Authorization: 'Bearer ' + jwt({ sub: 'alice' }) }, body: form });
    assert.equal(response.status, 400);
    assert.deepEqual(await files.listByUser('alice'), []);
});

test('incomplete multipart body is rejected without persisting data or breaking later uploads', async t => {
    const { base, files } = await fixture(t);
    const response = await fetch(base + '/api/files/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + jwt({ sub: 'alice' }), 'Content-Type': 'multipart/form-data; boundary=audit-incomplete' },
        body: '--audit-incomplete\r\nContent-Disposition: form-data; name="file"; filename="partial.txt"\r\n\r\npartial',
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await files.listByUser('alice'), []);
    const form = new FormData();
    form.append('file', new Blob(['complete']), 'complete.txt');
    const retry = await fetch(base + '/api/files/upload', { method: 'POST', headers: { Authorization: 'Bearer ' + jwt({ sub: 'alice' }) }, body: form });
    assert.equal(retry.status, 201);
});
