import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TEST_A2A_SECRET } from './helpers/test-env.mjs';

test('deleting a Runner Session removes its persisted A2A Tasks', async t => {
  const express = (await import('express')).default;
  const { TaskState } = await import('@a2a-js/sdk');
  const { createSessionRouter } = await import('../dist/routes/session.routes.js');
  const { buildRunnerA2ARouter } = await import('../dist/a2a/server.js');
  const { PersistentTaskStore } = await import('../dist/a2a/task-store.js');
  const { SessionTombstones } = await import('../dist/utils/session-tombstones.js');
  const { runnerAuth } = await import('../dist/middleware/runner-auth.middleware.js');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-session-task-delete-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const taskRoot = path.join(root, 'a2a', 'tasks');
  const taskStore = new PersistentTaskStore(taskRoot);
  await taskStore.ready;
  const task = contextId => ({
    id: `task-${contextId}`,
    contextId,
    status: { state: TaskState.TASK_STATE_COMPLETED, timestamp: new Date().toISOString() },
    artifacts: [],
    history: [],
    metadata: {},
  });
  const caller = { tenant: '', user: { isAuthenticated: true, userName: 'user-1' } };
  await taskStore.save(task('delete-session'), caller);
  await taskStore.save(task('keep-session'), caller);
  const a2aRouter = buildRunnerA2ARouter(taskStore);
  const tombstones = new SessionTombstones(path.join(root, 'deleted-sessions.json'));

  const app = express();
  app.use(runnerAuth);
  app.use(express.json());
  app.use(createSessionRouter({ cleanupA2ATasks: a2aRouter.cleanupSession, tombstones }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  }));

  const response = await fetch(`http://127.0.0.1:${server.address().port}/sessions/delete-session`, {
    method: 'DELETE',
    headers: { 'X-A2A-Secret': TEST_A2A_SECRET },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(await taskStore.load('task-delete-session', caller), undefined);
  assert.equal((await taskStore.load('task-keep-session', caller)).contextId, 'keep-session');
  const replay = await fetch(`http://127.0.0.1:${server.address().port}/sessions`, {
    method: 'POST',
    headers: { 'X-A2A-Secret': TEST_A2A_SECRET, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: 'delete-session', userId: 'user-1' }),
  });
  assert.equal(replay.status, 409);
  assert.equal((await replay.json()).code, 'SESSION_DELETED');
  const last = await fetch(`http://127.0.0.1:${server.address().port}/sessions/keep-session`, {
    method: 'DELETE', headers: { 'X-A2A-Secret': TEST_A2A_SECRET },
  });
  assert.equal(last.status, 200);
  await assert.rejects(fs.stat(taskRoot), { code: 'ENOENT' });
});
