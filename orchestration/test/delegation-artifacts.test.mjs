import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { once } from 'node:events';

test('local and cross-host SDK delegation read the same user files and return outputs without copying', async t => {
  process.env.A2A_SHARED_SECRET = 'artifact-test-secret';
  process.env.DELEGATION_CAPABILITY_SECRET = 'artifact-capability-secret';
  const express = (await import('express')).default;
  const { FileService } = await import('../src/files/file-service.ts');
  const { A2AClient } = await import('../src/a2a/client.ts');
  const { buildA2ARouter } = await import('../src/routes/a2a.ts');
  const { buildFilesRouter } = await import('../src/routes/files.ts');
  const { issueDelegationCapability } = await import('../src/orchestrator/delegation-capability.ts');
  const { buildRunnerA2ACardJson, buildRunnerA2ARouter } = await import('../container/runner/src/a2a/server.ts');
  const { runnerAuth } = await import('../container/runner/src/middleware/runner-auth.middleware.ts');
  const { InMemoryTaskStore } = await import('@a2a-js/sdk/server');
  const { startDelegation, delegationEvents } = await import('./helpers/a2a-client.mjs');
  const { FILE_ROOT } = await import('../src/config.ts');
  const nodes = [];
  t.after(async () => {
    for (const n of nodes) { n.server.closeAllConnections(); await new Promise(resolve => n.server.close(resolve)); }
  });
  for (const id of ['main', 'worker']) {
    const files = new FileService(FILE_ROOT); await files.ready;
    const records = [{ sessionId: `root-${id}`, agentId: id, mode: 'direct', userId: 'u1', status: 'active' }];
    const store = {
      indexLoaded: true, wasDeleted: () => false,
      get: sid => records.find(r => r.sessionId === sid), getAllBySessionId: sid => records.filter(r => r.sessionId === sid),
      getByAgent: (sid, aid) => records.find(r => r.sessionId === sid && r.agentId === aid),
      create: async record => { records.push(record); return record; },
    };
    const targets = new Map();
    const registry = { get: id => targets.get(id), getA2A: id => targets.get(id), listA2A: () => [...targets.values()] };
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.auth = { userId: req.get('x-forwarded-user') ?? 'u1', roles: ['service'] }; next(); });
    app.use('/api/files', buildFilesRouter(files));
    const calls = [], creates = [];
    app.post('/sessions', (req, res) => { creates.push(req.body); res.json({ ok: true }); });
    app.post('/sessions/:id/prompt/stream', async (req, res) => {
      calls.push(req.body);
      for (const attachment of req.body.attachments) assert.equal(await fs.readFile(attachment.containerPath, 'utf8'), 'original upload');
      const binding = creates.at(-1).storageBinding;
      assert.equal(binding.storageUserId, 'u1');
      const userRoot = await files.userRoot(binding.storageUserId);
      await fs.writeFile(path.join(userRoot, `${id}-report.txt`), `result from ${id}`);
      res.set('Content-Type', 'text/event-stream').end([
        { type: 'text_delta', delta: `Result from ${id}` },
        { type: 'tool_end', toolName: 'delegate_status', details: { delegateStatus: { status: 'success', summary: 'done', artifacts: [`${id}-report.txt`] } } },
        { type: 'done' },
      ].map(e => `data: ${JSON.stringify(e)}\n\n`).join(''));
    });
    if (id === 'main') app.use('/a2a', buildA2ARouter(new A2AClient(registry, store, files), registry, store, files));
    app.use('/a2a/protocol', runnerAuth);
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    app.get('/.well-known/agent-card.json', (_req, res) => res.json(buildRunnerA2ACardJson(base, id)));
    app.use('/a2a', buildRunnerA2ARouter(new InMemoryTaskStore(), base, id));
    targets.set(id, { id, endpoint: base, delegation: { enabled: true, maxParallel: 2 } });
    nodes.push({ id, files, targets, calls, creates, base, server });
  }
  const [source, target] = nodes;
  const cardUrl = `${target.base}/.well-known/agent-card.json`;
  source.targets.set('worker', { id: 'worker', endpoint: target.base });
  source.targets.set('remote-worker', { id: 'remote-worker', a2a: { cardUrl } });
  const input = await source.files.saveFile({ uploadedBy: 'u1', originalName: 'input.txt', buffer: Buffer.from('original upload') });
  const token = issueDelegationCapability({ sessionId: 'root-main', agentId: 'main', userId: 'u1' });
  for (const [i, toAgentId] of ['worker', 'remote-worker'].entries()) {
    const task = await (await startDelegation(source.base, {
      fromAgentId: 'main', fromSessionId: 'root-main', toAgentId, prompt: 'read selected input',
      shareFileIds: i === 0 ? [input.fileId] : undefined, filePaths: i === 1 ? ['input.txt'] : undefined,
      runId: `run-shared-${i}`, traceId: 'shared-trace',
    }, { 'X-Delegation-Capability': token })).done;
    assert.equal(task.state, 3, task.statusText);
    const event = delegationEvents(task).find(e => e.type === 'delegation_end');
    assert.equal(event.artifacts.length, 1, JSON.stringify(event));
    assert.deepEqual(event.undeliveredFiles ?? [], []);
    assert.equal(target.calls.at(-1).attachments.length, 1);
    assert.deepEqual(target.calls.at(-1).attachments[0].fileRef, input.fileRef);
    assert.equal(target.calls.at(-1).traceId, 'shared-trace');
    const delivered = await source.files.readFile(event.artifacts[0].fileId, 'u1');
    assert.equal(delivered.buffer.toString(), 'result from worker');
    assert.match(event.result, /\/api\/files\/f_/);
    assert.match(event.result, /"relativePath":"worker-report\.txt"/);
    assert.ok(!event.result.includes(event.artifacts[0].containerPath), 'The model-facing handoff must not advertise the container path');
    assert.doesNotMatch(event.result, /read_shared_file|\/api\/sessions\//);
    await source.files.releaseSessions(() => false);
    assert.equal((await source.files.readFile(event.artifacts[0].fileId, 'u1')).buffer.toString(), 'result from worker');
  }
  assert.deepEqual((await fs.readdir(await source.files.userRoot('u1'))).sort(), ['input.txt', 'worker-report.txt']);
  assert.equal((await source.files.listForSession('u1', 'unrelated-session')).length, 2);
  assert.equal((await fetch(`${source.base}/api/files/${input.fileId}`, { headers: { 'x-forwarded-user': 'u2' } })).status, 404);
});

test('a missing required file prevents dispatch and releases admission for a corrected request', async t => {
  const express = (await import('express')).default;
  const { buildA2ARouter } = await import('../src/routes/a2a.ts');
  const { FileService } = await import('../src/files/file-service.ts');
  const { issueDelegationCapability } = await import('../src/orchestrator/delegation-capability.ts');
  const { startDelegation } = await import('./helpers/a2a-client.mjs');
  let calls = 0;
  const registry = { get: id => ({ id, endpoint: 'http://unused', delegation: { enabled: true, maxParallel: 1 } }), getA2A: id => ({ id }) };
  const store = { getByAgent: () => ({ mode: 'direct', userId: 'u1', status: 'active' }) };
  const app = express(); app.use(express.json());
  app.use('/a2a', buildA2ARouter({ callStream: async (_req, send) => { calls++; send({ type: 'delegation_end' }); return { status: 'done' }; } }, registry, store, new FileService()));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const token = issueDelegationCapability({ sessionId: 'p', agentId: 'main', userId: 'u1' });
  const send = filePaths => startDelegation(`http://127.0.0.1:${server.address().port}`, { fromAgentId: 'main', fromSessionId: 'p', toAgentId: 'worker', prompt: 'task', filePaths }, { 'X-Delegation-Capability': token });
  assert.match((await (await send(['absent.txt'])).done).statusText, /ATTACHMENT_FAILED/);
  assert.equal(calls, 0);
  await (await send([])).done;
  assert.equal(calls, 1);
});

test('artifact checksums, traversal and disguised executables are checked on the shared file itself', async () => {
  const { FileService } = await import('../src/files/file-service.ts');
  const { receiveArtifacts, rewriteArtifactCards } = await import('../src/orchestrator/delegation-artifacts.ts');
  const files = new FileService();
  const root = await files.userRoot('artifact-user');
  await fs.writeFile(path.join(root, 'report.txt'), 'finished');
  await fs.writeFile(path.join(root, 'disguised.pdf'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]));
  const req = { forwardedUserId: 'artifact-user' }, signal = new AbortController().signal;
  await assert.rejects(receiveArtifacts(files, req, 'http://unused', [], [{ sourcePath: 'report.txt', sha256: 'wrong' }], signal), /checksum mismatch/);
  await assert.rejects(receiveArtifacts(files, req, 'http://unused', ['../secret'], undefined, signal), { code: 'INVALID_PATH' });
  await assert.rejects(receiveArtifacts(files, req, 'http://unused', ['disguised.pdf'], undefined, signal), { code: 'FILE_TYPE_BLOCKED' });
  const artifacts = await receiveArtifacts(files, req, 'http://unused', ['report.txt'], undefined, signal);
  const result = rewriteArtifactCards('```file-card\n{"relativePath":"report.txt","downloadPath":"/old-host/file"}\n```', req, artifacts);
  assert.match(result, /\/api\/files\/f_/); assert.doesNotMatch(result, /old-host/);
});
