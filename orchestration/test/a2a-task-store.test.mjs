import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('A2A tasks persist across restarts, scope by caller, and settle interrupted work', async t => {
  const { TaskState } = await import('@a2a-js/sdk');
  const { PersistentTaskStore } = await import('../container/runner/src/a2a/task-store.ts');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'a2a-task-store-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const context = { tenant: '', user: { isAuthenticated: true, userName: 'user-1' } };
  const otherUser = { tenant: '', user: { isAuthenticated: true, userName: 'user-2' } };
  const task = (id, state, artifacts = []) => ({
    id,
    contextId: 'delegated-session',
    status: { state, timestamp: new Date().toISOString() },
    artifacts,
    history: [],
    metadata: {},
  });
  const firstStore = new PersistentTaskStore(root);
  await firstStore.ready;
  await firstStore.save(task('interrupted-task', TaskState.TASK_STATE_WORKING), context);
  await firstStore.save(task('finished-task', TaskState.TASK_STATE_COMPLETED, [{
    artifactId: 'file-1',
    name: 'result.txt',
    description: '',
    parts: [{
      content: { $case: 'raw', value: Buffer.from('persisted bytes') },
      metadata: {},
      filename: 'result.txt',
      mediaType: 'text/plain',
    }],
    metadata: {},
    extensions: [],
  }]), context);
  await firstStore.save({ ...task('other-session-task', TaskState.TASK_STATE_COMPLETED), contextId: 'other-session' }, context);

  const restartedStore = new PersistentTaskStore(root);
  await restartedStore.ready;
  const interrupted = await restartedStore.load('interrupted-task', context);
  assert.equal(interrupted.status.state, TaskState.TASK_STATE_FAILED);
  assert.match(interrupted.status.message.parts[0].content.value, /A2A_RUNNER_RESTARTED/);
  assert.equal((await restartedStore.load('finished-task', context)).status.state, TaskState.TASK_STATE_COMPLETED);
  assert.equal(await restartedStore.load('finished-task', otherUser), undefined);

  const firstPage = await restartedStore.list({
    tenant: '',
    contextId: 'delegated-session',
    status: TaskState.TASK_STATE_UNSPECIFIED,
    pageSize: 1,
    pageToken: '',
    historyLength: 0,
    statusTimestampAfter: undefined,
    includeArtifacts: true,
  }, context);
  assert.equal(firstPage.tasks.length, 1);
  assert.notEqual(firstPage.nextPageToken, '');
  const secondPage = await restartedStore.list({
    tenant: '',
    contextId: 'delegated-session',
    status: TaskState.TASK_STATE_UNSPECIFIED,
    pageSize: 1,
    pageToken: firstPage.nextPageToken,
    historyLength: 0,
    statusTimestampAfter: undefined,
    includeArtifacts: true,
  }, context);
  assert.equal(firstPage.totalSize, 2);
  assert.equal(secondPage.tasks.length, 1);
  const finished = [...firstPage.tasks, ...secondPage.tasks].find(item => item.id === 'finished-task');
  assert.equal(finished.artifacts[0].parts[0].content.value.toString(), 'persisted bytes');

  await restartedStore.deleteContext('delegated-session');
  assert.equal(await restartedStore.load('finished-task', context), undefined);
  assert.equal((await restartedStore.load('other-session-task', context)).contextId, 'other-session');
  const afterDeletion = new PersistentTaskStore(root);
  await afterDeletion.ready;
  assert.equal(await afterDeletion.load('interrupted-task', context), undefined);
  assert.equal((await afterDeletion.load('other-session-task', context)).contextId, 'other-session');
});
