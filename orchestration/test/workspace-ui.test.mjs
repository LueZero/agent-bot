import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { once } from 'node:events';
import { WorkspaceUiStore,buildWorkspaceUiRouter,workspaceSessionId,retainWorkspaceSession } from '../src/workspace/ui-store.ts';

test('workspace presentation state is durable, serialized and owner scoped',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'workspace-ui-'));
  const own={sessionId:'root-1',agentId:'main',userId:'alice',mode:'direct'},child={sessionId:'root-1~worker_',agentId:'worker',userId:'alice',mode:'delegated'},foreign={sessionId:'foreign',agentId:'main',userId:'bob',mode:'direct'};
  const sessions={indexLoaded:true,wasDeleted(){return false},getByAgent(id,agent){return[own,child,foreign].find(row=>row.sessionId===id&&row.agentId===agent)},listByUser(user){return[own,child,foreign].filter(row=>row.userId===user)}};
  const app=express();app.use(express.json());app.use((req,_res,next)=>{req.auth={userId:req.headers['x-test-user']??'alice'};next()});
  app.use('/ui',buildWorkspaceUiRouter(sessions,new WorkspaceUiStore(root)));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));const absolute=path.resolve(root);assert.ok(absolute.startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(absolute).startsWith('workspace-ui-'));await fs.rm(absolute,{recursive:true,force:true})});
  const url='http://127.0.0.1:'+server.address().port+'/ui?agentId=main';
  const post=(body,user='alice')=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json','x-test-user':user},body:JSON.stringify(body)});
  const id=workspaceSessionId('main','root-1');
  const initialRevision=(await new WorkspaceUiStore(root).read('alice','main')).state.revision;
  assert.equal((await post({name:{id,value:'我的對話'}})).status,200);
  const results=await Promise.all([post({action:'set',ids:[id],pinned:true}),post({action:'read',ids:[id]})]);assert.ok(results.every(result=>result.status===200));
  const saved=await new WorkspaceUiStore(root).read('alice','main');assert.equal(saved.names[id],'我的對話');assert.ok(saved.state.sessions[id].pinnedAt);assert.ok(saved.state.readAt[id]);assert.ok(saved.state.revision>=initialRevision+3);
  assert.equal((await post({action:'set',ids:[workspaceSessionId('main','foreign')],archived:true})).status,403);
  assert.equal((await post({name:{id:workspaceSessionId('worker','root-1~worker_'),value:'不能改委派'}})).status,403);
  assert.equal((await post({action:'set',ids:[id],pinned:true},'bob')).status,403);
  const other=await(await fetch(url,{headers:{'x-test-user':'bob'}})).json();assert.deepEqual(other.names,{});
  assert.equal((await post({preview:{id:workspaceSessionId('worker','root-1~worker_'),value:'委派工作預覽'}})).status,200);
  assert.equal((await post({preview:{id:workspaceSessionId('main','foreign'),value:'不能讀取'}})).status,400);
  assert.equal((await new WorkspaceUiStore(root).read('alice','main')).previews[workspaceSessionId('worker','root-1~worker_')],'委派工作預覽');
  assert.equal((await post({action:'read',ids:[workspaceSessionId('worker','root-1~worker_')]})).status,200);
  own.status='deleting';
  assert.equal((await post({name:{id,value:'late name'}})).status,403);
  assert.equal((await post({preview:{id,value:'late preview'}})).status,400);
  assert.equal((await post({action:'read',ids:[id]})).status,403);
  own.status='active';
  const files=await fs.readdir(root);await fs.writeFile(path.join(root,files[0]),'corrupt json');
  assert.equal((await fetch(url)).status,503);assert.equal((await post({name:{id,value:'不得覆寫損壞資料'}})).status,503);
  assert.equal(await fs.readFile(path.join(root,files[0]),'utf8'),'corrupt json');
});

async function testStore(t){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'workspace-ui-'));
 t.after(async()=>{const absolute=path.resolve(root);assert.ok(absolute.startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(absolute).startsWith('workspace-ui-'));await fs.rm(absolute,{recursive:true,force:true})});
 return new WorkspaceUiStore(root);
}
test('sweeping removes parent and child UI data across agent scopes while keeping live sessions and project preferences',async t=>{
 const store=await testStore(t),parent=workspaceSessionId('main','deleted-parent'),child=workspaceSessionId('worker','deleted-parent~worker'),live=workspaceSessionId('main','live'),bob=workspaceSessionId('main','bob-live');
 await store.change('alice','main',value=>{value.names[parent]='deleted title';value.previews={[parent]:'private parent',[child]:'private child',[live]:'keep'};value.state.sessions[parent]={pinnedAt:1};value.state.readAt={[parent]:1,[child]:2};value.state.projects.workspace={root:'/workspace',pinnedAt:1}});
 await store.change('alice','worker',value=>{value.previews={[child]:'child in another scope'}});
 await store.change('bob','main',value=>{value.names[bob]='Bob';value.previews={[bob]:'private Bob'}});
 const result=await store.sweep(id=>new Set([live,bob]).has(id));assert.equal(result.errors.length,0);assert.equal(result.deletedFiles,1);
 const saved=await store.read('alice','main');assert.deepEqual(saved.names,{});assert.deepEqual(saved.previews,{[live]:'keep'});assert.deepEqual(saved.state.sessions,{});assert.equal(saved.state.readAt,undefined);assert.equal(saved.state.projects.workspace.pinnedAt,1);
 assert.deepEqual((await store.read('alice','worker')).names,{});assert.equal((await store.read('bob','main')).names[bob],'Bob');assert.equal((await fs.readdir(store.root)).filter(name=>name.endsWith('.json')).length,2);
});
test('empty UI scopes disappear and defaults do not recreate them',async t=>{
 const store=await testStore(t),id=workspaceSessionId('main','gone');await store.change('alice','main',value=>{value.previews={[id]:'gone'};value.state.readAt={[id]:1}});
 const previousRevision=(await store.read('alice','main')).state.revision;
 assert.equal((await store.sweep(()=>false)).deletedFiles,1);assert.deepEqual(await fs.readdir(store.root),[]);
 assert.ok((await store.read('alice','main')).state.revision>previousRevision);
 await store.change('alice','main',()=>{},()=>false);await store.change('alice','main',value=>{value.state.projectOrder=['/workspace']});assert.deepEqual(await fs.readdir(store.root),[]);
});
test('authoritative retention keeps pending remote data out of UI state and preserves data when no index loaded',()=>{
 const id=workspaceSessionId('worker','parent~worker');let record={status:'active'},deleted=false;
 const sessions={indexLoaded:true,getByAgent(){return record},wasDeleted(){return deleted}};
 assert.equal(retainWorkspaceSession(sessions,id),true);record.status='deleting';assert.equal(retainWorkspaceSession(sessions,id),false);record=undefined;assert.equal(retainWorkspaceSession(sessions,id),false);
 sessions.indexLoaded=false;assert.equal(retainWorkspaceSession(sessions,id),true);deleted=true;assert.equal(retainWorkspaceSession(sessions,id),false);
});
test('a sweep waits for a first in-flight write and prevents deleted session content from reappearing',async t=>{
 const store=await testStore(t),second=new WorkspaceUiStore(store.root),id=workspaceSessionId('main','in-flight');
 let unblock,entered;const gate=new Promise(resolve=>unblock=resolve),started=new Promise(resolve=>entered=resolve),save=store.save.bind(store);
 store.save=async(...args)=>{entered();await gate;return save(...args)};
 const write=store.change('alice','main',value=>{value.previews={[id]:'late preview'}});await started;
 const cleanup=second.sweep(()=>false,new Set([id]));unblock();await write;const result=await cleanup;
 assert.equal(result.errors.length,0);assert.deepEqual(await fs.readdir(store.root),[]);
});
