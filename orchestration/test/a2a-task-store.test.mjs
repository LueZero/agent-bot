import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TaskState } from '@a2a-js/sdk';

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

async function directoryStore(t){
 const {PersistentTaskStore}=await import('../container/runner/src/a2a/task-store.ts');const temporary=await fs.mkdtemp(path.join(os.tmpdir(),'a2a-task-directory-')),root=path.join(temporary,'a2a','tasks');
 t.after(async()=>{const absolute=path.resolve(temporary);assert.ok(absolute.startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(absolute).startsWith('a2a-task-directory-'));await fs.rm(absolute,{recursive:true,force:true})});
 const store=new PersistentTaskStore(root);await store.ready;return{store,root,temporary,PersistentTaskStore};
}
const caller=userName=>({tenant:'',user:{isAuthenticated:true,userName}});
const finished=(id,contextId)=>({id,contextId,status:{state:TaskState.TASK_STATE_COMPLETED,timestamp:new Date().toISOString()},artifacts:[],history:[],metadata:{}});

test('last task deletion removes its caller directory and empty task tree and creates it again on demand',async t=>{
 const {store,root,temporary}=await directoryStore(t);assert.equal(await fs.stat(root).then(()=>true,()=>false),false);
 await store.save(finished('first','deleted-context'),caller('alice'));await store.deleteOwnerContext('deleted-context','alice');
 assert.equal(await fs.stat(root).then(()=>true,()=>false),false);assert.equal(await fs.stat(path.join(temporary,'a2a')).then(()=>true,()=>false),false);
 await store.save(finished('second','new-context'),caller('alice'));assert.equal((await store.load('second',caller('alice'))).contextId,'new-context');
 await store.deleteOwnerContext('new-context','alice');await store.deleteOwnerContext('new-context','alice');assert.equal(await fs.stat(root).then(()=>true,()=>false),false);
});
test('directory cleanup preserves other sessions, owners, and the context tombstone journal',async t=>{
 const {store,root,temporary}=await directoryStore(t);await store.save(finished('remove','deleted'),caller('alice'));await store.save(finished('keep','live'),caller('alice'));await store.save(finished('other','deleted'),caller('bob'));
 const journal=path.join(temporary,'a2a','contexts');await fs.mkdir(journal);await fs.writeFile(path.join(journal,'retained.json'),'{"status":"deleted"}');
 await store.deleteOwnerContext('deleted','alice');assert.equal((await fs.readdir(root)).length,2);assert.equal((await store.load('keep',caller('alice'))).id,'keep');assert.equal((await store.load('other',caller('bob'))).id,'other');
 await store.deleteOwnerContext('live','alice');assert.equal((await fs.readdir(root)).length,1);await store.deleteOwnerContext('deleted','bob');assert.equal(await fs.stat(root).then(()=>true,()=>false),false);assert.ok(await fs.stat(path.join(journal,'retained.json')));
});
test('startup removes legacy empty caller directories without creating new task scaffolding',async t=>{
 const {root,temporary,PersistentTaskStore}=await directoryStore(t);await fs.mkdir(path.join(root,'a'.repeat(64)),{recursive:true});
 const restarted=new PersistentTaskStore(root);await restarted.ready;assert.equal(await fs.stat(root).then(()=>true,()=>false),false);
 await fs.mkdir(path.join(temporary,'a2a'));const absent=new PersistentTaskStore(root);await absent.ready;assert.equal(await fs.stat(path.join(temporary,'a2a')).then(()=>true,()=>false),false);
});
test('managed direct context cleanup removes only the matching caller directory',async t=>{
 const {store,root}=await directoryStore(t);const managed=owner=>({tenant:'',user:{isAuthenticated:true,userName:owner,grant:{}}});
 await store.save(finished('alice-task','same-context'),managed('alice-managed'));await store.save(finished('bob-task','same-context'),managed('bob-managed'));
 await store.deleteContext('same-context','alice-managed');assert.equal((await fs.readdir(root)).length,1);assert.equal((await store.load('bob-task',managed('bob-managed'))).id,'bob-task');await store.deleteContext('same-context','bob-managed');assert.equal(await fs.stat(root).then(()=>true,()=>false),false);
});
test('directory cleanup is serialized with a new task write between mkdir and rename',async t=>{
 const {store,root}=await directoryStore(t);await store.save(finished('old','deleted'),caller('alice'));
 let release,entered;const gate=new Promise(resolve=>release=resolve),started=new Promise(resolve=>entered=resolve),rename=fs.rename;
 fs.rename=async(...args)=>{entered();await gate;return rename(...args)};t.after(()=>{fs.rename=rename});
 const saving=store.save(finished('new','live'),caller('alice'));await started;const deleting=store.deleteOwnerContext('deleted','alice');release();await Promise.all([saving,deleting]);fs.rename=rename;
 assert.equal((await fs.readdir(root)).length,1);assert.equal((await store.load('new',caller('alice'))).id,'new');assert.equal(await store.load('old',caller('alice')),undefined);
});

test('empty task-tree cleanup waits for context-journal creation and preserves its tombstone',async t=>{
 const {store,root,temporary}=await directoryStore(t);const {SessionJournal}=await import('../container/runner/src/a2a/sessions.ts');await store.save(finished('old','deleted'),caller('alice'));
 const contexts=path.join(temporary,'a2a','contexts'),journal=new SessionJournal(contexts);let release,entered;const gate=new Promise(resolve=>release=resolve),started=new Promise(resolve=>entered=resolve),mkdir=fs.mkdir;
 fs.mkdir=async(directory,...args)=>{if(directory===contexts){await mkdir(path.dirname(contexts),{recursive:true});entered();await gate}return mkdir(directory,...args)};t.after(()=>{fs.mkdir=mkdir});
 const saving=journal.save({contextId:'journal-context',owner:'alice',sessionId:'journal-context',status:'deleted',operations:{}});await started;
 let deleted=false;const deleting=store.deleteOwnerContext('deleted','alice').then(()=>{deleted=true});await new Promise(resolve=>setTimeout(resolve,25));assert.equal(deleted,false,'pruning must wait for the journal write');release();await Promise.all([saving,deleting]);fs.mkdir=mkdir;
 await assert.rejects(fs.stat(root),{code:'ENOENT'});assert.equal((await fs.readdir(contexts)).length,1);assert.equal((await journal.load('journal-context')).status,'deleted');
});
