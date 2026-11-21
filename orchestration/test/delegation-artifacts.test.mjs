import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

test('two nodes exchange required attachments and generated artifacts in either direction', async () => {
  process.env.A2A_SHARED_SECRET = 'artifact-test-secret';
  process.env.DELEGATION_CAPABILITY_SECRET = 'artifact-capability-secret';
  const express = (await import('express')).default;
  const { FileService } = await import('../src/files/file-service.ts');
  const { A2ARouter } = await import('../src/orchestrator/a2a-router.ts');
  const { buildA2ARouter } = await import('../src/routes/a2a.ts');
  const { buildFilesRouter } = await import('../src/routes/files.ts');
  const { issueDelegationCapability } = await import('../src/orchestrator/delegation-capability.ts');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-artifact-test-'));
  const nodes = [];
  try {
    for (const id of ['main', 'worker']) {
      const files = new FileService(path.join(root, id));
      await files.ready;
      const records = [{ sessionId: `root-${id}`, agentId: id, mode: 'direct', userId: 'u1', status: 'active' }];
      const store = {
        indexLoaded: true,
        get: sessionId => records.find(record => record.sessionId === sessionId),
        getAllBySessionId: sessionId => records.filter(record => record.sessionId === sessionId),
        getByAgent: (sessionId, agentId) => records.find(record => record.sessionId === sessionId && record.agentId === agentId),
        create: async record => { records.push(record); return record; },
      };
      const targets = new Map();
      const registry = {
        get: target => targets.get(target), getA2A: target => targets.get(target),
        listA2A: () => [...targets.values()],
      };
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.auth = { userId: req.get('x-forwarded-user') ?? 'u1', roles: ['service'] }; next(); });
      app.use('/api/files', buildFilesRouter(files));
      const calls = [];
      app.post('/sessions', (req, res) => { assert.equal(req.body.mode, 'delegated'); res.json({ ok: true }); });
      app.post('/sessions/:id/prompt/stream', (req, res) => {
        calls.push(req.body);
        res.set('Content-Type', 'text/event-stream');
        res.end([
          { type: 'text_delta', delta: `Result from ${id}` },
          { type: 'tool_end', toolName: 'delegate_status', details: { delegateStatus: { status: 'success', summary: 'done', artifacts: ['report.txt'] } } },
          { type: 'done' },
        ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
      });
      app.get('/sessions/:id/workspace/report.txt', (_req, res) => res.type('text/plain').send(`binary result from ${id}`));
      // Before the prompt only an unchanged file exists; afterwards the child also wrote files it did not declare.
      app.get('/sessions/:id/workspace', (_req, res) => res.json([
        { relativePath: 'old.txt', size: 1, modifiedAt: 1 },
        ...(calls.length ? [
          { relativePath: 'report.txt', size: 2, modifiedAt: 2 },
          { relativePath: 'notes.md', size: 3, modifiedAt: 3 },
          { relativePath: '.cache/tmp', size: 4, modifiedAt: 4 },
        ] : []),
      ]));
      app.use('/a2a', buildA2ARouter(new A2ARouter(registry, store, files), registry, store, files));
      const server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const base = `http://127.0.0.1:${server.address().port}`;
      targets.set(id, { id, endpoint: base, delegation: { enabled: true, maxParallel: 2 } });
      nodes.push({ id, files, records, store, calls, targets, base, server });
    }
    for (const [source, destination] of [[nodes[0], nodes[1]], [nodes[1], nodes[0]]]) {
      const alias = `remote-${destination.id}`;
      source.targets.set(alias, { id: alias, remoteAgentId: destination.id, remoteOrchestrator: destination.base });
      const parent = `root-${source.id}`;
      const attachment = await source.files.saveFile({
        buffer: Buffer.from(`input from ${source.id}`), originalName: 'input.txt', mimeType: 'text/plain', uploadedBy: 'u1', accessSessions: [parent],
      });
      const token = issueDelegationCapability({ sessionId: parent, agentId: source.id, userId: 'u1' });
      const { sharedContainerPath } = await import('../src/files/file-service.ts');
      const sourcePath = sharedContainerPath(attachment.storagePath);
      const call = () => fetch(`${source.base}/a2a/call/stream`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Delegation-Capability': token },
        body: JSON.stringify({ fromAgentId: source.id, fromSessionId: parent, toAgentId: alias, prompt: `read ${sourcePath}`, shareFileIds: [attachment.fileId, sourcePath], runId: `run-${source.id}`, traceId: 'shared-trace' }),
      });
      const response = await call();
      const events = (await response.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
      assert.equal(events.at(-1).type, 'delegation_end', JSON.stringify(events));
      const result = events.at(-1);
      const received = destination.calls.at(-1).attachments[0];
      assert.equal(destination.calls.at(-1).attachments.length, 1, 'fileId and its /shared path are the same attachment');
      assert.equal(destination.files.listByUser('u1').filter(file => file.sessionBound && file.originalName === 'input.txt').length, 1);
      assert.notEqual(received.fileId, attachment.fileId);
      // Source-node paths in the task text are rewritten to the target node's copy.
      assert.ok(destination.calls.at(-1).message.startsWith(`read ${received.containerPath}`), destination.calls.at(-1).message);
      assert.ok(!destination.calls.at(-1).message.includes(sourcePath));
      assert.equal((await destination.files.readFile(received.fileId, 'u1')).buffer.toString(), `input from ${source.id}`);
      // Platform-made copies are owned by their sessions; the user's own upload is not.
      assert.equal(destination.files.getMetadata(received.fileId).sessionBound, true);
      assert.equal(attachment.sessionBound, undefined);
      assert.equal(destination.calls.at(-1).traceId, 'shared-trace');
      assert.equal(result.artifacts.length, 1);
      const artifact = result.artifacts[0];
      const local = await source.files.readFile(artifact.fileId, 'u1');
      assert.equal(local.buffer.toString(), `binary result from ${destination.id}`);
      assert.equal(local.record.sha256, artifact.sha256);
      assert.equal(local.record.sessionBound, true);
      assert.match(result.result, /read_shared_file path=/);
      assert.match(result.result, new RegExp(`/api/sessions/${parent}/files/`));
      assert.ok(source.files.listForSession('u1', parent).some(file => file.fileId === artifact.fileId));
      assert.deepEqual(source.files.listForSession('u1', 'unrelated-session'), []);
      assert.ok(source.records.some(record => record.agentId === alias && record.mode === 'delegated'));
      // Unlisted output is reported across the hop instead of being silently left behind.
      assert.deepEqual(result.undeliveredFiles, ['notes.md']);
      // The target records which node owns the parent, so its idle cleanup can ask that node first.
      const child = destination.records.find(record => record.mode === 'delegated' && record.agentId === destination.id);
      assert.match(child.originOrchestrator, /^https?:\/\//);
    }

    // Liveness is answered only to trusted nodes; a deleting or unknown parent reads as gone.
    const { ORCHESTRATOR_INSTANCE_ID } = await import('../src/orchestrator/session-liveness.ts');
    const liveness = (base, id, headers = { 'X-A2A-Secret': 'artifact-test-secret' }) =>
      fetch(`${base}/a2a/sessions/${id}/liveness`, { headers });
    const [main] = nodes;
    assert.deepEqual(await (await liveness(main.base, 'root-main')).json(), { instanceId: ORCHESTRATOR_INSTANCE_ID, exists: true });
    assert.equal((await (await liveness(main.base, 'missingParent')).json()).exists, false);
    assert.equal((await liveness(main.base, 'root-main', {})).status, 401);
    main.records[0].status = 'deleting';
    assert.equal((await (await liveness(main.base, 'root-main')).json()).exists, false);
    main.records[0].status = 'active';
    // A node that could not load its index must not claim the parent is gone.
    main.store.indexLoaded = false;
    assert.equal((await liveness(main.base, 'missingParent')).status, 503);
    main.store.indexLoaded = true;

    // A closed child session is never resumed by a late delegation.
    const closedChild = main.records.find(record => record.mode === 'delegated');
    closedChild.status = 'deleting';
    main.records[0].status = 'active';
    const { issueDelegationCapability: issue } = await import('../src/orchestrator/delegation-capability.ts');
    const late = await fetch(`${main.base}/a2a/call/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Delegation-Capability': issue({ sessionId: 'root-main', agentId: 'main', userId: 'u1' }) },
      body: JSON.stringify({ fromAgentId: 'main', fromSessionId: 'root-main', toAgentId: closedChild.agentId, prompt: 'again', runId: 'run-late' }),
    });
    assert.match(await late.text(), /SESSION_CLOSED/);

    // Uploads: the stored type comes from the extension allowlist, executables are refused.
    const upload = async (name, content, type) => {
      const form = new FormData();
      form.append('file', new Blob([content], { type }), name);
      return fetch(`${main.base}/api/files/upload`, { method: 'POST', body: form });
    };
    const page = await upload('page.html', '<p>x</p>', 'text/plain');
    assert.equal(page.status, 201);
    const pageRecord = await page.json();
    assert.equal(pageRecord.mimeType, 'text/html');
    const download = await fetch(`${main.base}/api/files/${pageRecord.fileId}`);
    assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
    await download.arrayBuffer();
    assert.equal((await (await upload('data.xyz', 'opaque', 'text/html')).json()).mimeType, 'application/octet-stream');
    for (const [name, content] of [['tool.exe', 'anything'], ['notes.txt', Buffer.from([0x4d, 0x5a, 0x90, 0x00])]]) {
      const refused = await upload(name, content, 'text/plain');
      assert.equal(refused.status, 415, name);
      assert.equal((await refused.json()).code, 'FILE_TYPE_BLOCKED');
    }
  } finally {
    for (const node of nodes) {
      node.server.closeAllConnections();
      await new Promise(resolve => node.server.close(resolve));
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('required attachment failure prevents dispatch and releases admission for correction', async () => {
  const express = (await import('express')).default;
  const { buildA2ARouter } = await import('../src/routes/a2a.ts');
  const { issueDelegationCapability } = await import('../src/orchestrator/delegation-capability.ts');
  let calls = 0;
  let readable = false;
  let remote;
  const shares = [];
  const registry = { get: id => ({ id, endpoint: 'http://unused-runner', remoteOrchestrator: remote, delegation: { enabled: true, maxParallel: 1 } }), getA2A: id => ({ id }) };
  const store = { getByAgent: () => ({ mode: 'direct', userId: 'u1', status: 'active' }) };
  const app = express();
  app.use(express.json());
  app.post('/api/files/upload', (_req, res) => res.status(503).end());
  app.use('/a2a', buildA2ARouter({ callStream: async (_req, send) => { calls++; send({ type: 'delegation_end' }); } }, registry, store, {
    readFile: async () => {
      if (!readable) throw new Error('file missing');
      return { buffer: Buffer.from('input'), record: { fileId: 'input', uploadedBy: 'u1', originalName: 'input.txt', mimeType: 'text/plain', storagePath: 'u1/input' } };
    },
    shareWithSession: async (...args) => { shares.push(args); },
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const token = issueDelegationCapability({ sessionId: 'p', agentId: 'worker', userId: 'u1' });
    const send = shareFileIds => fetch(`http://127.0.0.1:${server.address().port}/a2a/call/stream`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Delegation-Capability': token },
      body: JSON.stringify({ fromAgentId: 'worker', fromSessionId: 'p', toAgentId: 'main', prompt: 'task', shareFileIds }),
    });

    assert.match(await (await send(['missing'])).text(), /ATTACHMENT_FAILED/);
    assert.equal(calls, 0);
    assert.match(await (await send([])).text(), /delegation_end/);
    assert.equal(calls, 1);
    readable = true;
    assert.match(await (await send(['input'])).text(), /delegation_end/);
    assert.equal(calls, 2);
    assert.deepEqual(shares, [['input', 'u1', 'p~bWFpbg']]);
    remote = `http://127.0.0.1:${server.address().port}`;
    assert.match(await (await send(['input'])).text(), /ATTACHMENT_FAILED/);
    assert.equal(calls, 2);
    assert.equal(shares.length, 1, 'failed remote upload must not grant local child access');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('artifact checksum and path errors fail without registering a delivered file', async () => {
  const express = (await import('express')).default;
  const { receiveArtifacts, rewriteArtifactCards } = await import('../src/orchestrator/delegation-artifacts.ts');
  let writes = 0;
  const files = { saveFile: async () => { writes++; } };
  const request = { fromSessionId: 'parent', childSessionId: 'parent~Yg', forwardedUserId: 'u1', toAgentId: 'b', runId: 'run' };
  const app = express();
  app.get('/api/files/file-1', (_req, res) => res.send('changed bytes'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    await assert.rejects(receiveArtifacts(files, request, endpoint, [], [{ fileId: 'file-1', sourcePath: 'report.txt', sha256: 'wrong' }], new AbortController().signal), /checksum mismatch/);
    await assert.rejects(receiveArtifacts(files, request, endpoint, ['../secret'], undefined, new AbortController().signal), /workspace-relative/);
    assert.equal(writes, 0);
    const rewritten = rewriteArtifactCards('```file-card\n{"relativePath":"report.txt","downloadPath":"/old-host/file"}\n```', request, [{ sourcePath: 'report.txt', fileId: 'delivered' }]);
    assert.match(rewritten, /\/api\/sessions\/parent\/files\/delivered/);
    assert.doesNotMatch(rewritten, /old-host/);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('runner-visible shared paths use POSIX separators even for Windows-written records', async () => {
  const { FileService, sharedContainerPath } = await import('../src/files/file-service.ts');
  assert.equal(sharedContainerPath('u1\\abc_in.txt'), '/shared/u1/abc_in.txt');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-shared-path-'));
  try {
    const files = new FileService(root);
    await files.ready;
    const record = await files.saveFile({ buffer: Buffer.from('x'), originalName: 'in.txt', mimeType: 'text/plain', uploadedBy: 'u1' });
    assert.equal(record.storagePath, `u1/${record.fileId}_in.txt`);
    const byPath = await files.readFile(`/shared/u1/${record.fileId}_in.txt`, 'u1');
    assert.equal(byPath.record.fileId, record.fileId);
    await assert.rejects(files.readFile(`/shared/u1/${record.fileId}_in.txt`, 'u2'), /Access denied/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('session-bound delegated copies are removed only when no live session can reach them', async () => {
  const express = (await import('express')).default;
  const { FileService } = await import('../src/files/file-service.ts');
  const { buildFilesRouter } = await import('../src/routes/files.ts');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-session-bound-'));
  try {
    const files = new FileService(root);
    await files.ready;
    const save = (name, accessSessions, sessionBound) => files.saveFile({
      buffer: Buffer.from(name), originalName: `${name}.txt`, mimeType: 'text/plain', uploadedBy: 'u1', accessSessions, sessionBound,
    });
    const upload = await save('upload', ['parent']);
    const artifact = await save('artifact', ['parent', 'parent~Yg'], true);
    const inFlight = await save('in-flight', ['other~Yg'], true);
    const exists = record => fs.access(path.join(root, record.storagePath)).then(() => true, () => false);

    // Remote node: the child is deleted but this node never had the caller's parent session.
    assert.equal(await files.releaseSessions(id => id === 'parent', ['parent~Yg']), 0);
    assert.equal(await files.releaseSessions(() => false, ['parent~Yg']), 1);
    assert.equal(files.getMetadata(artifact.fileId), undefined);
    assert.equal(await exists(artifact), false);
    assert.ok(files.getMetadata(upload.fileId), 'user uploads are never removed with a session');
    assert.ok(files.getMetadata(inFlight.fileId), 'scoped release must not touch other sessions');

    assert.equal(await files.releaseSessions(() => false), 1);
    assert.equal(files.getMetadata(inFlight.fileId), undefined);
    const reloaded = new FileService(root);
    await reloaded.ready;
    assert.deepEqual(reloaded.listByUser('u1').map(file => file.fileId), [upload.fileId]);

    const app = express();
    app.use((req, _res, next) => { req.auth = { userId: 'u1', roles: [req.get('x-role')] }; next(); });
    app.use('/api/files', buildFilesRouter(files));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const post = async role => {
        const form = new FormData();
        form.append('file', new Blob(['x'], { type: 'text/plain' }), 'x.txt');
        form.append('sessionId', 's1');
        form.append('sessionBound', 'true');
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/files/upload`, { method: 'POST', headers: { 'X-Role': role }, body: form });
        return (await response.json()).sessionBound;
      };
      assert.equal(await post('service'), true);
      assert.equal(await post('user'), undefined, 'users cannot mark their uploads for automatic deletion');
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a delegated agent cannot return an executable as an artifact', async () => {
  const { FileService } = await import('../src/files/file-service.ts');
  const { receiveArtifacts } = await import('../src/orchestrator/delegation-artifacts.ts');
  const { createServer } = await import('node:http');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-artifact-policy-'));
  const runner = createServer((_req, res) => res.end(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02])));
  runner.listen(0, '127.0.0.1');
  await once(runner, 'listening');
  try {
    const files = new FileService(root);
    await files.ready;
    const request = { fromSessionId: 'parent', childSessionId: 'child', runId: 'run-1', toAgentId: 'worker', forwardedUserId: 'u1' };
    await assert.rejects(
      receiveArtifacts(files, request, `http://127.0.0.1:${runner.address().port}`, ['build/report.pdf'], undefined, new AbortController().signal),
      error => error.code === 'ARTIFACT_FAILED' && /not allowed/.test(error.message),
    );
    assert.deepEqual(files.listByUser('u1'), []);
  } finally {
    runner.closeAllConnections();
    await new Promise(resolve => runner.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});
