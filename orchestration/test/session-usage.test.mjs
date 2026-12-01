import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import express from 'express';
import { sessionUsage } from '../src/session/session-usage.ts';
import { buildSessionsRouter } from '../src/routes/sessions.ts';

const zero={inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,totalCostUsd:0};
const child={sessionId:'child',agentId:'worker',userId:'alice',mode:'delegated',status:'active',tokenUsage:zero};
test('delegated totals use only matching owned Run usage and include both cache classes',async()=>{
  const records=[
    {runId:'one',toAgentId:'worker',userId:'alice',status:'done',usage:{inputTokens:100,outputTokens:20,cacheReadTokens:30,cacheWriteTokens:40,totalCostUsd:0.1}},
    {runId:'two',toAgentId:'worker',userId:'alice',status:'error',usage:{inputTokens:50,outputTokens:5,cacheReadTokens:1,cacheWriteTokens:2,totalCostUsd:0.2}},
    {runId:'foreign',toAgentId:'worker',userId:'bob',usage:{inputTokens:9000}},
    {runId:'other-agent',toAgentId:'main',userId:'alice',usage:{inputTokens:8000}},
    {runId:'ambiguous',userId:'alice',usage:{inputTokens:7000}},
    {runId:'pending',toAgentId:'worker',userId:'alice',status:'running'},
  ];
  const actual=await sessionUsage({sessionRuns:async()=>records},child);
  assert.equal(actual.tokenUsageSource,'runs');assert.deepEqual({...actual.tokenUsage,totalCostUsd:Number(actual.tokenUsage.totalCostUsd.toFixed(2))},{inputTokens:150,outputTokens:25,cacheReadTokens:31,cacheWriteTokens:42,totalCostUsd:0.3});
  assert.deepEqual(child.tokenUsage,zero,'observation must not rewrite Session counters');
});
test('direct usage keeps its Session totals and missing delegated usage has an explicit source',async()=>{
  const direct={...child,mode:'direct',tokenUsage:{...zero,inputTokens:123,outputTokens:45}};
  const actual=await sessionUsage({sessionRuns(){throw Error('must not read other Runs')}},direct);assert.deepEqual(actual.tokenUsage,direct.tokenUsage);assert.equal(actual.tokenUsageSource,'session');
  assert.deepEqual(await sessionUsage({sessionRuns:async()=>[]},child),{tokenUsage:zero,tokenUsageSource:'session'});
});
async function listen(t,app){const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve)}));return`http://127.0.0.1:${server.address().port}`}
test('owned stats can read stored totals without probing or restoring the Runner',async t=>{
  const calls=[],target=express();target.use((req,res)=>{calls.push(req.method+' '+req.path);res.sendStatus(404)});
  const endpoint=await listen(t,target),session={...child,mode:'direct',agentEndpoint:endpoint,tokenUsage:{...zero,inputTokens:321}};
  const store={getByAgent:(id,agent)=>id===session.sessionId&&agent===session.agentId?session:undefined};
  const app=express();app.use((req,_res,next)=>{req.auth={userId:req.get('x-test-user')??'alice'};next()});app.use(buildSessionsRouter(store));
  const base=await listen(t,app),url=base+'/child/stats?agentId=worker';
  let response=await fetch(url+'&live=0');assert.equal(response.status,200);let value=await response.json();assert.equal(value.tokenUsage.inputTokens,321);assert.equal(value.contextUsage,null);assert.deepEqual(calls,[]);
  response=await fetch(url);assert.equal(response.status,200);value=await response.json();assert.equal(value.contextUsage,null);assert.deepEqual(calls,['GET /sessions/child/runtime'],'a legacy stats route must not be called');
  const before=calls.length;assert.equal((await fetch(url,{headers:{'x-test-user':'bob'}})).status,404);assert.equal(calls.length,before);
});
test('current context is read only from a loaded Runner with the read-only runtime contract',async t=>{
  let loaded=false;const calls=[],target=express();
  target.get('/sessions/child/runtime',(_req,res)=>{calls.push('runtime');res.json({version:1,loaded})});
  target.get('/sessions/child/stats',(_req,res)=>{calls.push('stats');res.json({contextUsage:{tokens:800,contextWindow:4096,percent:800/4096*100}})});
  const session={...child,mode:'direct',agentEndpoint:await listen(t,target),tokenUsage:{...zero,inputTokens:12000,outputTokens:2300}};
  const store={getByAgent:()=>session},app=express();app.use((req,_res,next)=>{req.auth={userId:'alice'};next()});app.use(buildSessionsRouter(store));const url=await listen(t,app)+'/child/stats?agentId=worker';
  let actual=await(await fetch(url)).json();assert.equal(actual.contextUsage,null);assert.deepEqual(calls,['runtime']);
  loaded=true;actual=await(await fetch(url)).json();assert.equal(actual.contextUsage.tokens,800);assert.equal(actual.tokenUsage.inputTokens,12000);assert.deepEqual(calls,['runtime','runtime','stats']);
});
