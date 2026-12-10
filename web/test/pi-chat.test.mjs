import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { JSDOM, VirtualConsole } from 'jsdom';
import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import postcss from 'postcss';
import { captureVisual } from './helpers/visual-snapshot.mjs';

// Use the shipped menu rules so a body portal outside the workspace loses its
// positioning in this test too. JSDOM does not perform browser layout.
const menuRules=[];
postcss.parse(await readFile('src/vendor/pi-web/chat/chat.css','utf8')).walkRules(rule=>{
  if(['.pi-chat .sidebar-menu','.pi-chat .sidebar-menu-item','.pi-chat .sidebar-sheet-layer','.pi-chat .sidebar-sheet'].includes(rule.selector))menuRules.push(rule.toString());
});

const script = (await build({
  stdin: { contents: 'import React from "react"; import { createRoot } from "react-dom/client"; import ChatPage from "./src/pages/bot/ChatPage"; import { platformFetch, PlatformEventSource } from "./src/components/bot/pi-chat/transport"; import { configureWorkspace,workspaceContext } from "./src/components/bot/pi-chat/context"; import { setChatStorageScope } from "./src/components/bot/pi-chat/storage"; import { getDraft,setDraft } from "./src/vendor/pi-web/chat/lib/draft-store"; import {setSessionViewSnapshot,getSessionViewSnapshot} from "./src/vendor/pi-web/chat/lib/session-view-cache"; window.testViews={setSessionViewSnapshot,getSessionViewSnapshot}; window.testDrafts={getDraft,setDraft};window.testScope=(userId)=>{configureWorkspace({...workspaceContext(),userId});setChatStorageScope(userId)}; window.testPlatformFetch = platformFetch; window.testPlatformEvents = PlatformEventSource; createRoot(document.getElementById("root")).render(<ChatPage/>);', resolveDir: process.cwd(), loader: 'tsx' },
  bundle: true, write: false, outdir: '.test-output', platform: 'browser', format: 'iife', jsx: 'automatic', target: 'es2022',
  loader: { '.css': 'empty', '.woff2': 'empty', '.woff': 'empty' }, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
  plugins: [{ name: 'platform-contexts', setup(build) {
    build.onResolve({ filter: /^@ozymandiasthegreat\/vad$/ }, () => ({ path: 'vad', namespace: 'test-vad' }));
    build.onLoad({ filter: /.*/, namespace: 'test-vad' }, () => ({ contents: 'export const VADMode={AGGRESSIVE:2}; export const VADEvent={ERROR:-1,SILENCE:0,VOICE:1}; export default async function(){return class {processFrame(frame){return frame[0]>500?1:0} destroy(){}}}', loader: 'js' }));
    build.onResolve({ filter: /context\/(AuthContext|AppContext)$/ }, args => ({ path: args.path, namespace: 'test-context' }));
    build.onLoad({ filter: /.*/, namespace: 'test-context' }, args => ({ contents: args.path.endsWith('AuthContext') ? 'export function useAuth() { return { member: window.testMember, token: "test-user-token", logout: async()=>{window.testLoggedOut=true} }; }' : 'export function useApp() { return { apiConnected: true }; }', loader: 'js' }));
  } }],
})).outputFiles.find(file => file.path.endsWith('.js')).text;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, description) { const end = Date.now() + 5000; while (Date.now() < end) { if (await check()) return; await sleep(20); } throw Error('Timeout: ' + description); }
function json(value, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }); }
const insightFixture=sessionId=>({id:'insight-1',sessionId,userId:'alice',title:'如何整理團隊知識與代理人協作流程',summary:'將對話整理成可重複使用的工作方式，保留資料來源與實際執行結果。',agentsInvolved:['main','worker'],turnCount:4,a2aCount:1,inputTokens:1200,outputTokens:300,userPrompts:[{text:'請依據檔案整理重點並說明來源。'}],suggestedPrompts:[{text:'整理成三項行動與交付檔案。',why:'指定產出形式有助於後續工作。'}],qaPatterns:[{situation:'任務需要多位代理人處理',approach:'由父對話彙整委派結果並保留檔案參照。'}],tags:['工作流程','代理人協作'],isPartial:false,status:'draft',score:80,helpfulVotes:0,createdAt:'2026-11-30T00:00:00Z',updatedAt:'2026-11-30T00:00:00Z'});
async function mount(t, options = {}) {
  const calls = [], errors = [], blobs=[], flags = {version:1,revision:0,sessions:{},projects:{}}, names={}, previews={}, sessions=[...(options.savedSessions ?? [])], history = options.savedHistory ?? [
    { id: 'user-1', role: 'user', content: '歷史問題', timestamp: '2026-11-30T00:00:00Z' },
    { id: 'assistant-1', role: 'assistant', content: options.history ?? '原版工作區歷史回答', timestamp: '2026-11-30T00:00:01Z' },
  ];
  let stopped=false, activeRunId=options.serverRunning?'server-run-1':null;const deleted=new Set();
  let tasks=[{id:'task-1',ownerUserKey:'alice',agentId:'main',agentFolder:'main',prompt:'整理今日工作資料並產出摘要，檔案路徑：/workspace/reports/daily-summary.md',scheduleType:'cron',scheduleCron:'0 9 * * *',status:'active',maxRetry:0,timeoutSec:600,tags:[],createdAt:'2026-11-30T00:00:00Z',updatedAt:'2026-11-30T00:00:00Z'}];
  const queue={steering:[],followUp:[]};
  let finishPresentation;
  const runtime=(sessionId='session-1',agentId='main')=>options.unreachableChild&&sessionId==='child-1'
    ? {version:1,sessionId,agentId,availability:'unavailable',state:'unknown',loaded:false,activeRun:null,readOnly:true,controls:{}}
    : options.standardPeer && agentId === 'peer' ? { version:1,sessionId,agentId,availability:'available',state:activeRunId?'running':'idle',loaded:false,model:null,
      activeRun:activeRunId?{runId:activeRunId,kind:'prompt'}:null,capabilities:{resolved:false,tools:[]},queues:{supported:false},
      controls:{prompt:!activeRunId,compact:false,abort:false,steer:false,followUp:false} }
    : ({version:1,sessionId,agentId,observedAt:Date.now(),availability:'available',state:options.unknown?'unknown':stopped?'idle':activeRunId?'running':'idle',loaded:true,
    activeRun:activeRunId&&!stopped?{runId:activeRunId,kind:'prompt',deadlineAt:Date.now()+60000}:null,
    model:{id:'actual-model',name:'實際模型',provider:'test',contextWindow:4096},thinkingLevel:'off',
    capabilities:{resolved:true,tools:[{name:'read',description:'實際檔案讀取',parameters:{type:'object',properties:{path:{type:'string'}}}}]},
    queues:{supported:true,scope:'user',...queue},controls:{prompt:!options.unknown&&(!activeRunId||stopped),compact:!options.unknown&&(!activeRunId||stopped),abort:!!activeRunId&&!stopped,steer:!!activeRunId&&!stopped&&!options.unknown,followUp:!!activeRunId&&!stopped&&!options.unknown,recall:false}});
  const vc = new VirtualConsole(); vc.on('jsdomError', error => errors.push(error.detail?.stack ?? error.stack)); vc.on('error', error => errors.push(error?.stack ?? String(error)));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost:5174' + (options.entry ?? '/chat'), runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc });
  const w = dom.window;
  w.testAnalysisFailure=!!options.analysisFailure;w.testPublishFailure=!!options.publishFailure;w.testScheduleFailure=!!options.scheduleFailure;
  const styles=w.document.createElement('style');styles.textContent=menuRules.join('\n');w.document.head.appendChild(styles);
  Object.assign(w, { Response, Headers, TextEncoder, TextDecoder, AbortController, AbortSignal, ReadableStream, structuredClone });
  if (options.trackTimeouts) {
    const setTimeout = w.setTimeout.bind(w);
    w.testTimeouts = [];
    w.setTimeout = (callback, delay, ...args) => {
      w.testTimeouts.push({ delay, run: () => callback(...args) });
      return setTimeout(callback, delay, ...args);
    };
  }
  Object.defineProperty(w, 'crypto', { value: webcrypto });
  w.testMember = { id: options.userId ?? 'alice', username: 'Alice', display_name:'Alice', auth_source:options.manual?'manual':'ad', is_admin: false, permissions: options.canSchedule?[{canSchedule:true,groupFolder:'main'}]:[] };
  w.localStorage.setItem('token', 'test-user-token'); w.localStorage.setItem('chat_agent_id', 'main'); w.localStorage.setItem('chat_session_id', 'session-1');
  if (options.savedRun) w.localStorage.setItem('pi-chat:run:alice:bWFpbg.session-1', JSON.stringify({ runId: options.savedRun, agentId: 'main', sessionId: 'session-1' }));
  if(options.mobile)Object.defineProperty(w,'innerWidth',{value:390});
  w.matchMedia = media => ({ matches:options.mobile&&(/max-width/.test(media)||/pointer: coarse/.test(media))||false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.HTMLElement.prototype.scrollIntoView = function () {}; w.HTMLElement.prototype.scrollTo = function () {};
  w.HTMLElement.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, right: 1000, bottom: 700, width: 1000, height: 700 });
  w.HTMLCanvasElement.prototype.getContext = () => ({ measureText: value => ({ width: String(value).length * 8 }) });
  w.CSS = { escape: value => String(value) };
  w.testAddSession = row => sessions.push(row);
  Object.defineProperty(w.document, 'fonts', { value: { ready: Promise.resolve(), addEventListener() {}, removeEventListener() {} } });
  w.URL.createObjectURL = value => {blobs.push(value);return 'blob:http://localhost/generated-image'}; w.URL.revokeObjectURL = () => {};
  w.fetch = async (input, init = {}) => {
    const url = new URL(String(input), w.location.href), path = url.pathname.replace('/api/orchestration', '');
    calls.push({ path, init, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body });
    if(path==='/api/sessions/runtime'){
      if(w.testRuntimeLimited)return new Response('Too many requests', {status:429,headers:{'Retry-After':'47'}});
      return json({sessions:JSON.parse(init.body).sessions.map(row=>runtime(row.sessionId,row.agentId))});
    }
    if(path.endsWith('/runtime'))return json(runtime(path.split('/')[3],url.searchParams.get('agentId')));
    if(path==='/api/messages/steer'||path==='/api/messages/follow-up'){queue[path.endsWith('steer')?'steering':'followUp'].push(JSON.parse(init.body).message);return json({ok:true})}
    if(path==='/api/voice/tickets')return json({ticket:'voice-test-ticket',expiresAt:Date.now()+30000});
    if (path === '/api/agents') return json([{ id: 'main', name: '主要代理人', contextWindow: 32000 },...(options.withChild?[{id:'worker',name:'工作代理人',contextWindow:4096}]:[]),...(options.standardPeer?[{id:'peer',name:'A2A Peer',model:'catalog-label'}]:[])]);
    if (path === '/api/sessions'&&init.method!=='POST'&&options.empty) return json(sessions.filter(row=>!deleted.has(row.id)));
    if (path.endsWith('/prompts')) return json([{ source: 'prompt', name: 'review', description: '檢查' }]);
    if (path.endsWith('/skills')) return json([{ source: 'skill', name: 'report', description: '產生報表' }]);
    if (path === '/api/sessions'&&init.method==='POST'){const created={id:'session-new',agentId:JSON.parse(init.body).agentId,mode:'direct',createdAt:'2026-11-30T00:00:04Z'};sessions.push(created);return json(created,201)}
    if (path === '/api/sessions/session-1'&&init.method==='DELETE'){
      if(options.deleteFailure)return json({error:'Unable to persist Session deletion state',code:'TOMBSTONE_UNAVAILABLE'},500);
      deleted.add('session-1');deleted.add('child-1');
      return options.deletePending?json({ok:false,status:'deleting',code:'SESSION_DELETE_PENDING'},202):json({ok:true});
    }
    if (path === '/api/sessions') return json([{ id: 'session-1', agentId: 'main', mode:options.readOnly?'delegated':'direct', firstPrompt: '既有對話', createdAt: '2026-11-30T00:00:00Z', readOnly: options.readOnly ?? false },...sessions,...(options.withChild?[{id:'child-1',agentId:'worker',mode:'delegated',parentSessionId:options.voiceChild?'voice-root':'session-1',parentAgentId:options.voiceChild?'pi-voice':'main',...(options.voiceChild?{displayParentSessionId:'session-1',displayParentAgentId:'main'}:{}),readOnly:true,createdAt:'2026-11-30T00:00:01Z',tokenUsage:{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,totalCostUsd:0}}]:[])].filter(row=>!deleted.has(row.id)&&!(w.testMissingParent&&row.id==='session-1')));
    if(path==='/api/workspace/ui'){if(init.method==='POST'){const body=JSON.parse(init.body);if(body.preview)previews[body.preview.id]=body.preview.value;else if(body.name)names[body.name.id]=body.name.value;else if(body.ids)for(const id of body.ids){flags.sessions[id]??={};if(body.pinned!==undefined)flags.sessions[id].pinnedAt=body.pinned?Date.now():undefined;if(body.archived!==undefined)flags.sessions[id].archivedAt=body.archived?Date.now():undefined}flags.revision++}return json({state:flags,names,previews})}
    if(path==='/api/agents/worker')return json({id:'worker',provider:'test',model:'worker-model'});
    if(path==='/api/members/auth/me/password')return json({ok:true});
    if (path.endsWith('/messages')) return json(path.includes('/child-1/')?[{id:'child-request',role:'user',content:'委派請求',timestamp:'2026-11-30T00:00:00Z'},{id:'child-result',role:'assistant',content:'委派結果',timestamp:'2026-11-30T00:00:01Z'}]:w.testVoiceHistory?[...history,{id:'voice-request',role:'user',content:'語音任務',timestamp:'2026-11-30T00:00:02Z'},{id:'voice-result',role:'assistant',content:'代理人實際結果',timestamp:'2026-11-30T00:00:03Z'}]:history);
    if (path.endsWith('/stats')) return json({ sessionId: path.split('/')[3], tokenUsage: options.metering?{inputTokens:12000,outputTokens:2300,cacheReadTokens:3000,cacheWriteTokens:400,totalCostUsd:0.034}:undefined, contextUsage: options.metering&&!options.noContext?{tokens:2000,contextWindow:4096,percent:2000/4096*100}:null, contextBudget: null, activeContextActivity: null, lastPromptActivity: null });
    if(path.endsWith('/analyze')&&init.method==='POST'){
      if(w.testAnalysisFailure)return json({error:'分析服務暫時無法使用'},503);
      const encode=event=>new TextEncoder().encode('data: '+JSON.stringify(event)+'\n\n');
      return new Response(new ReadableStream({start(controller){controller.enqueue(encode({type:'progress',message:'分析測試對話'}));const finish=()=>{controller.enqueue(encode({type:'result',data:insightFixture(path.split('/')[3])}));controller.close()};if(options.analysisHold)w.finishAnalysis=finish;else finish()}}),{headers:{'Content-Type':'text/event-stream'}});
    }
    if(path.endsWith('/analyze/publish'))return w.testPublishFailure?json({error:'無法更新公開狀態'},503):json({...insightFixture(path.split('/')[3]),status:JSON.parse(init.body).status});
    if(path==='/api/tasks/me/schedulable-folders')return json(['main']);
    if(path==='/api/tasks'){
      if(w.testScheduleFailure)return json({error:'無法讀取排程服務'},503);
      if(init.method==='POST'){const task={...tasks[0],...JSON.parse(init.body),id:'task-created',status:'active',ownerUserKey:'alice',createdAt:'2026-11-30T00:00:00Z'};tasks.push(task);return json(task,201)}return json(tasks);
    }
    if(path==='/api/tasks/task-1/status'){const status=JSON.parse(init.body).status;tasks=tasks.map(task=>task.id==='task-1'?{...task,status}:task);return json({ok:true})}
    if(path==='/api/tasks/task-1/trigger')return json({runId:'schedule-run-1'});
    if(path==='/api/tasks/task-1/runs')return json([{id:'schedule-run-1',taskId:'task-1',sessionId:'scheduled-session',status:'done',retryCount:0,result:'工作摘要已產出：reports/daily-summary.md',triggeredAt:'2026-11-30T00:00:00Z',startedAt:'2026-11-30T00:00:01Z',finishedAt:'2026-11-30T00:00:03Z'}]);
    if(path==='/api/tasks/task-1'&&init.method==='DELETE'){tasks=tasks.filter(task=>task.id!=='task-1');return json({ok:true})}
    if (path === '/api/files') return json([{fileId:'plot',relativePath:'plot.png',originalName:'plot.png',fileRef:{storageDomainId:'shared-main',relativePath:'plot.png'},mimeType:'image/png',sizeBytes:10,uploadedAt:Date.now()},{fileId:'report',relativePath:'report.html',originalName:'report.html',mimeType:'text/html',sizeBytes:50,uploadedAt:Date.now()}]);
    if(path==='/api/files/directory')return json({entries:[{name:'plot.png',isDirectory:false,size:10,modifiedAt:Date.now()},{name:'report.html',isDirectory:false,size:50,modifiedAt:Date.now()}]});
    if (path === '/api/runtime-policy'&&options.failPolicy)return json({error:'Policy unavailable'},503);
    if (path === '/api/runtime-policy') return json({ revision: 'test', client: { controlTimeoutMs: 30000, abortTimeoutMs: 10000 } });
    if (path === '/api/messages/compact') return new Response([{ type: 'compaction_start' }, { type: 'compaction_end', tokensBefore: 2000, tokensAfter: 500, summary: '保留任務摘要' }, { type: 'done' }].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream' } });
    if (path === '/api/messages/send') {
      const body = JSON.parse(init.body);
      if (options.standardPeer && body.agentId === 'peer') {
        activeRunId = body.runId;
        history.push({ id: body.runId+'-user', role:'user', content:body.message });
        return new Response(new ReadableStream({ start(controller) {
          let sequence=0;
          const emit = event => controller.enqueue(new TextEncoder().encode(`id: ${sequence++}\ndata: ${JSON.stringify(event)}\n\n`));
          emit({type:'session_start'}); emit({type:'text_delta',delta:'Peer '}); emit({type:'text_delta',delta:'answer'});
          w.finishPeer = () => {
            activeRunId=null; history.push({id:body.runId+'-assistant',role:'assistant',content:'Peer answer'});
            emit({type:'done'}); controller.close();
          };
        } }), {headers:{'Content-Type':'text/event-stream','X-A2A-Session':'1'}});
      }
      if (options.rejectAttachment) return json({ code: 'FILE_NOT_FOUND', error: '執行端找不到指定附件' }, 404);
      if (options.runError) {
        activeRunId = body.runId;
        const event = options.runError === 'unconfirmed'
          ? { type: 'error', code: 'STOP_UNCONFIRMED', stopConfirmed: false, message: 'not confirmed yet' }
          : { type: 'error', code: 'MODEL_ERROR', message: 'model refused' };
        return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
      }
      if(options.hold)activeRunId=body.runId;
      history.push({ id: 'user-2', role: 'user', content: body.message, timestamp: '2026-11-30T00:00:02Z' });
      if (options.presentations) history.push({
        id: 'tool-result', role: 'toolResult', toolCallId: 'report-1', toolName: 'report', content: 'done',
        timestamp: '2026-11-30T00:00:02Z', blocks: options.presentations.map((card, contentIndex) => ({ type: 'toolPresentation', card, contentIndex })),
      });
      const fileTool = options.directFile ? 'link_file' : 'delegate_agent';
      const fileResult = options.directFile ? '```file-card\n' + JSON.stringify(options.fileArtifact) + '\n```' : 'Worker completed';
      if (options.fileArtifact) history.push({
        id: 'verified-file', role: 'toolResult', toolCallId: 'file-1', toolName: fileTool, content: fileResult,
        timestamp: '2026-11-30T00:00:02Z', blocks: options.directFile ? [{ type: 'text', text: fileResult, contentIndex: 0 }]
          : [{ type: 'fileArtifact', card: options.fileArtifact, contentIndex: 0 }],
      });
      history.push({ id: 'assistant-2', role: 'assistant', content: '新的串流回答', timestamp: '2026-11-30T00:00:03Z' });
      if (options.hold) return new Response(new ReadableStream({ start(controller) {
        const events = [{ type: 'session_start' }, ...(options.delegationProgress ? [{ type: 'tool_start', toolName: 'delegate_agent', toolCallId: 'delegate-1', args: { agentId: 'worker', task: '分析資料' } }, { type: 'tool_progress', toolName: 'delegate_agent', toolCallId: 'delegate-1', text: '遠端處理進度：正在分析資料' }] : [])];
        controller.enqueue(new TextEncoder().encode(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('')));
        init.signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true });
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
      const events = [{ type: 'text_start', blockId: 'answer' }, { type: 'text_delta', blockId: 'answer', delta: '新的串流回答' }, { type: 'text_end', blockId: 'answer' }, { type: 'done' }];
      if (options.fileArtifact) events.unshift(
        { type: 'tool_start', toolCallId: 'file-1', toolName: fileTool },
        { type: 'tool_end', toolCallId: 'file-1', toolName: fileTool, result: [{ type: 'text', text: fileResult }],
          ...(options.directFile ? {} : { fileArtifacts: [options.fileArtifact] }) },
      );
      if (options.presentations) return new Response(new ReadableStream({ start(controller) {
        const emit = event => controller.enqueue(new TextEncoder().encode('data: '+JSON.stringify(event)+'\n\n'));
        emit({ type: 'tool_start', toolCallId: 'report-1', toolName: 'report' });
        emit({ type: 'tool_end', toolCallId: 'report-1', toolName: 'report', result: 'done', presentations: options.presentations });
        finishPresentation = () => { events.forEach(emit); controller.close(); };
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (path === '/api/messages/abort') {stopped=true;return json({ stopped: true })}
    if (options.savedRun && path.endsWith('/runs/' + options.savedRun)) return json({error:'Run not found'}, 404);
    if (options.runError && path.includes('/runs/')) {
      if (!w.testConfirmRun) return json({ status: options.runError === 'unconfirmed' ? 'cancelling' : 'running' });
      activeRunId = null;
      return json(options.runError === 'unconfirmed' ? { status: 'error', errorCode: 'CANCELLED' } : { status: 'error', errorCode: 'MODEL_ERROR' });
    }
    if (path.includes('/runs/')) return json({ status: (options.hold||options.serverRunning||options.standardPeer&&activeRunId)&&!stopped?'running':stopped?'error':'done', ...(stopped?{errorCode:'CANCELLED'}:{}) });
    if (path === '/api/files/upload') {
      if (options.failUpload) return json({ error: '儲存服務無法寫入' }, 503);
      const file = init.body.get('file');
      return json({ fileId: 'image-1', originalName: file.name, relativePath: file.name, fileRef: { storageDomainId: 'shared-main', relativePath: file.name }, mimeType: file.type, sizeBytes: file.size, uploadedAt: Date.now() });
    }
    if (path.startsWith('/api/files/path/')) return new Response(path.endsWith('.html')?'<!doctype html><button>互動報表</button>':'image', { headers: { 'Content-Type':path.endsWith('.html')?'text/html':'image/png' } });
    throw Error('Unexpected route ' + path);
  };
  t.after(() => w.close());
  w.eval(script);
  await until(() => options.empty ? w.document.querySelector('.new-session-brand-name')?.textContent==='Agent Bot' : w.document.body.textContent.includes(options.entry?.includes('child-1')?'委派結果':'歷史問題'), 'history').catch(error=>{throw Error(error.message+'\n'+errors.join('\n')+'\nDOM: '+w.document.body.textContent.slice(0,2500)+'\nCalls: '+calls.map(call=>call.path).join(','))});
  return { w, calls, errors,blobs, history, sessions, finishPresentation: () => finishPresentation() };
}
async function type(f, text) {
  const input = f.w.document.querySelector('.chat-input-textarea'); assert.ok(input);
  Object.getOwnPropertyDescriptor(f.w.HTMLTextAreaElement.prototype, 'value').set.call(input, text);
  input.dispatchEvent(new f.w.Event('input', { bubbles: true })); await sleep(35);
  return input;
}
async function send(f, text) { const input = await type(f, text); input.dispatchEvent(new f.w.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })); }

test('a changed sidebar poll uses its returned list without repeating catalog and runtime requests', async t => {
  const f = await mount(t, { trackTimeouts: true });
  await until(() => f.w.testTimeouts.some(timer => timer.delay === 10000), 'initial sidebar poll scheduled');
  f.w.testAddSession({ id: 'remote-session', agentId: 'main', mode: 'direct', firstPrompt: '另一分頁的新對話',
    createdAt: new Date().toISOString() });
  const from = f.calls.length;
  f.w.testTimeouts.findLast(timer => timer.delay === 10000).run();
  await until(() => f.w.document.body.textContent.includes('另一分頁的新對話'), 'remote conversation appears in sidebar');
  const calls = f.calls.slice(from);
  for (const [path, method] of [['/api/sessions', 'GET'], ['/api/workspace/ui', 'GET'], ['/api/sessions/runtime', 'POST']]) {
    assert.equal(calls.filter(call => call.path === path && (call.init.method ?? 'GET') === method).length, 1,
      `${method} ${path}; recorded ${calls.map(call => `${call.init.method ?? 'GET'} ${call.path}`).join(', ')}`);
  }
  assert.deepEqual(f.errors, []);
});

test('sidebar waits for Retry-After on a rate-limited runtime poll even when the tab regains focus', async t => {
  const f = await mount(t, { trackTimeouts: true });
  await until(() => f.w.testTimeouts.some(timer => timer.delay === 10000), 'initial sidebar poll scheduled');
  f.w.testRuntimeLimited = true;
  f.w.testTimeouts.findLast(timer => timer.delay === 10000).run();
  await until(() => f.w.testTimeouts.some(({ delay }) => delay >= 46500 && delay <= 47000), 'Retry-After applied');
  const count = f.calls.filter(call => call.path === '/api/sessions/runtime').length;
  f.w.document.dispatchEvent(new f.w.Event('visibilitychange'));
  await sleep(50);
  assert.equal(f.calls.filter(call => call.path === '/api/sessions/runtime').length, count);
  assert.deepEqual(f.errors, []);
});

test('server-discovered Run can be observed and stopped without replaying a prompt', async t => {
  const f = await mount(t, { serverRunning: true });
  await until(() => [...f.w.document.querySelectorAll('button')].some(button => button.textContent.trim() === '停止'), 'server Run stop control');
  [...f.w.document.querySelectorAll('button')].find(button => button.textContent.trim() === '停止').click();
  await until(() => f.calls.some(call => call.path === '/api/messages/abort'), 'server Run abort');
  assert.equal(f.calls.find(call => call.path === '/api/messages/abort').body.runId, 'server-run-1');
  assert.equal(f.calls.filter(call => call.path === '/api/messages/send').length, 0);
  assert.ok(f.calls.some(call => call.path === '/api/sessions/runtime')); assert.deepEqual(f.errors, []);
});

test('a saved but missing Run stops polling only after its own Session confirms idle', async t => {
  const f = await mount(t, { savedRun: 'lost-run' });
  const journal = 'pi-chat:run:alice:bWFpbg.session-1';
  await until(() => f.w.localStorage.getItem(journal) === null, 'orphan Run released');
  const command = type => f.w.testPlatformFetch('/pi-native-api/agent/bWFpbg.session-1', { method:'POST', body:JSON.stringify({type}) });
  assert.equal((await (await command('get_state')).json()).data.isStreaming, false);
  assert.equal(f.calls.filter(c=>c.path.endsWith('/runs/lost-run')).length, 1);
  assert.equal(f.calls.some(c=>['/api/messages/send','/api/messages/abort'].includes(c.path)), false);
  await send(f, '手動開始下一則訊息');
  await until(() => f.calls.some(c=>c.path==='/api/messages/send'), 'composer unlocked');
});

test('a missing journal never unlocks an unknown Session or hides a different active Run', async t => {
  const id = 'pi-chat:run:alice:bWFpbg.session-1';
  const unknown = await mount(t, { savedRun:'lost-run', unknown:true });
  const command = (f, body) => f.w.testPlatformFetch('/pi-native-api/agent/bWFpbg.session-1', { method:'POST', body:JSON.stringify(body) });
  assert.equal((await command(unknown, {type:'prompt', message:'do not submit'})).status,409);
  assert.equal(JSON.parse(unknown.w.localStorage.getItem(id)).runId,'lost-run');
  const newer = await mount(t, { savedRun:'lost-run', serverRunning:true });
  await until(() => JSON.parse(newer.w.localStorage.getItem(id))?.runId === 'server-run-1', 'adopt actual Run');
  assert.equal(newer.calls.some(c=>c.path==='/api/messages/abort'||c.path==='/api/messages/send'),false);
  await command(newer, {type:'abort'});
  assert.deepEqual(newer.calls.filter(c=>c.path==='/api/messages/abort').map(c=>c.body.runId),['server-run-1']);
});

test('a Run missing from history but still holding the live lock remains stoppable', async t => {
  const f = await mount(t, { savedRun:'server-run-1', serverRunning:true });
  const journal = 'pi-chat:run:alice:bWFpbg.session-1';
  await until(() => f.calls.some(c=>c.path.endsWith('/runs/server-run-1')), 'missing history read');
  assert.equal(JSON.parse(f.w.localStorage.getItem(journal)).runId,'server-run-1');
  const stop = [...f.w.document.querySelectorAll('button')].find(button => button.textContent.trim() === '停止');
  assert.ok(stop); stop.click();
  await until(() => f.w.localStorage.getItem(journal) === null, 'confirmed idle after manual stop');
  assert.deepEqual(f.calls.filter(c=>c.path==='/api/messages/abort').map(c=>c.body.runId),['server-run-1']);
  assert.equal(f.calls.some(c=>c.path==='/api/messages/send'), false);
});

test('Runner attachment rejection restores the draft without polling or resending', async t => {
  const f = await mount(t, { rejectAttachment: true });
  const prompt = '請分析 @plot.png 的內容';
  await send(f, prompt);
  await until(() => f.w.document.body.textContent.includes('執行端找不到指定附件'), 'original rejection shown')
    .catch(error => { throw Error(`${error.message}; requests: ${f.calls.map(c=>c.path).slice(-16)}; UI: ${f.w.document.body.textContent.slice(-900)}; errors: ${f.errors}`); });
  assert.equal(f.w.document.querySelector('.chat-input-textarea').value, prompt);
  assert.equal(f.w.localStorage.getItem('pi-chat:run:alice:bWFpbg.session-1'),null);
  assert.equal(f.calls.filter(c=>c.path==='/api/messages/send').length,1);
  assert.equal(f.calls.some(c=>c.path.includes('/runs/')||c.path==='/api/messages/abort'),false);
});

test('stream errors settle once from the original Run status, not from the SSE frame', async t => {
  for (const runError of ['unconfirmed', 'model']) {
    const f = await mount(t, { runError, trackTimeouts: true });
    const id = 'bWFpbg.session-1';
    const journal = 'pi-chat:run:alice:' + id;
    const events = [];
    const source = new f.w.testPlatformEvents(`/pi-native-api/agent/${id}/events`);
    t.after(() => source.close());
    source.onmessage = event => events.push(JSON.parse(event.data));
    await until(() => events.some(event => event.type === 'connected'), 'bridge event subscription');
    await send(f, '等待 Run 最終結果');
    await until(() => f.w.testTimeouts.some(timer => timer.delay === 2000), 'Run remains under observation');
    assert.ok(f.w.localStorage.getItem(journal));
    assert.equal(events.some(event => ['prompt_error', 'prompt_done'].includes(event.type)), false);
    f.w.testConfirmRun = true;
    f.w.testTimeouts.findLast(timer => timer.delay === 2000).run();
    await until(() => events.some(event => event.type === 'prompt_done'), 'confirmed terminal event');
    assert.equal(f.w.localStorage.getItem(journal), null);
    assert.deepEqual(events.filter(event => event.type === 'prompt_error').map(event => event.errorMessage),
      runError === 'model' ? ['model refused'] : []);
    assert.equal(events.find(event => event.type === 'prompt_done').aborted, runError === 'unconfirmed');
    assert.equal(f.calls.filter(call => call.path === '/api/messages/send').length, 1);
    assert.equal(new Set(f.calls.filter(call => call.path.includes('/runs/')).map(call => call.path)).size, 1);
  }
});

test('actual tools, schemas and pending user controls come from the runtime snapshot', async t => {
  const f = await mount(t, { serverRunning: true });
  const command = body => f.w.testPlatformFetch('/pi-native-api/agent/bWFpbg.session-1', { method: 'POST', body: JSON.stringify(body) }).then(response => response.json());
  const tools = await command({ type: 'get_tools' }); assert.equal(tools.data[0].name, 'read'); assert.equal(tools.data[0].parameters.properties.path.type, 'string');
  await command({ type: 'steer', message: '補充測試資訊' });
  const current = await command({ type: 'get_state' }); assert.deepEqual(JSON.parse(JSON.stringify(current.data.queuedMessages)), { steering: ['補充測試資訊'], followUp: [] });
  assert.equal(current.data.model.id, 'actual-model'); assert.equal(current.data.queueSnapshotAvailable, true);
  assert.equal(f.calls.filter(call => call.path === '/api/messages/send').length, 0); assert.deepEqual(f.errors, []);
});

test('selecting an ordinary Card allows direct turns without offering managed Run controls', async t => {
  const f = await mount(t, { standardPeer:true });
  const doc = f.w.document, selector = doc.querySelector('select[aria-label="選擇代理人"]');
  selector.value = 'peer'; selector.dispatchEvent(new f.w.Event('change',{bubbles:true}));
  await until(() => doc.querySelector('.new-session-brand-name'), 'new peer conversation');
  const unsupported = '[title="停止 Agent"], [aria-label="引導"], [aria-label="後續訊息"], [aria-label="壓縮上下文"]';
  assert.equal(doc.querySelector(unsupported), null);
  await send(f, 'Read @plot.png please');
  await until(() => doc.body.textContent.includes('Peer answer'), 'plain text deltas rendered');
  assert.equal(doc.querySelector(unsupported), null);
  assert.equal(doc.querySelector('button[aria-label="傳送"]')?.disabled ?? true, true);
  const submitted = () => f.calls.filter(c=>c.path==='/api/messages/send').map(c=>c.body);
  assert.deepEqual(f.calls.filter(c=>c.path==='/api/sessions'&&c.init.method==='POST').map(c=>c.body), [{agentId:'peer'}]);
  assert.equal(submitted()[0].agentId, 'peer'); assert.equal(submitted()[0].fileRefs[0].relativePath,'plot.png');
  await send(f, 'Draft for the next turn');
  f.w.dispatchEvent(new f.w.KeyboardEvent('keydown', {key:'Escape',bubbles:true,cancelable:true}));
  assert.equal(doc.querySelector('.chat-input-textarea').value,'Draft for the next turn');
  assert.equal(submitted().length,1);
  f.w.finishPeer();
  await until(() => doc.querySelector('button[aria-label="傳送"]') && f.w.localStorage.getItem('pi-chat:run:alice:cGVlcg.session-new')===null, 'peer idle');
  const state = await f.w.testPlatformFetch('/pi-native-api/agent/cGVlcg.session-new', {method:'POST',body:JSON.stringify({type:'get_state'})}).then(r=>r.json());
  assert.equal(state.data.model,null); assert.equal(state.data.platformRuntime.controls.prompt,true);
  await send(f, '/compact please');
  await until(() => doc.body.textContent.includes('此對話目前不支援壓縮。'), 'typed command rejected');
  assert.equal(doc.querySelector('.chat-input-textarea').value, '/compact please');
  await send(f, 'Second');
  await until(() => submitted().length===2, 'next peer turn');
  assert.equal(submitted()[0].sessionId, submitted()[1].sessionId);
  assert.equal(f.calls.some(c=>/^\/api\/messages\/(compact|steer|follow-up|abort)$/.test(c.path)), false);
  f.w.finishPeer();
  await until(() => f.w.localStorage.getItem('pi-chat:run:alice:cGVlcg.session-new')===null, 'second peer turn ended');
  assert.deepEqual(f.errors, []);
});

test('unknown runtime blocks new work and displays its unconfirmed state', async t => {
  const f = await mount(t, { unknown: true });
  await until(() => f.w.document.body.textContent.includes('執行狀態尚未確認'), 'unconfirmed status').catch(error => { throw Error(error.message + '\nURL: ' + f.w.location.href + '\nDOM: ' + f.w.document.body.textContent.slice(0, 2000) + '\nCalls: ' + f.calls.map(call => call.path).join(',')); });
  const result = await f.w.testPlatformFetch('/pi-native-api/agent/bWFpbg.session-1', { method: 'POST', body: JSON.stringify({ type: 'prompt', message: '不能重送' }) });
  assert.equal(result.status, 409); assert.equal(f.calls.filter(call => call.path === '/api/messages/send').length, 0); assert.deepEqual(f.errors, []);
});

test('an unreachable delegated session without an active Run is not shown as running', async t => {
  const f = await mount(t, { withChild: true, unreachableChild: true });
  const id = 'd29ya2Vy.child-1';
  const sidebar = await f.w.testPlatformFetch('/pi-native-api/agent/running').then(response => response.json());
  assert.ok(sidebar.sessions.some(row => row.id === id), 'delegation history is retained');
  assert.ok(!sidebar.runningSessionIds.includes(id));
  const result = await f.w.testPlatformFetch(`/pi-native-api/agent/${id}`, {
    method: 'POST', body: JSON.stringify({ type: 'get_state' }),
  }).then(response => response.json());
  assert.equal(result.data.platformRuntime.state, 'unknown');
  assert.equal(result.data.isStreaming, false);
  assert.equal(result.data.isPromptRunning, false);
});

test('the workspace toolbar keeps the running delegated count and Session control together', async t => {
  for (const mobile of [false, true]) {
    const f = await mount(t, { withChild: true, serverRunning: true, mobile, metering: true });
    await until(() => f.w.document.querySelector('.ab-agent-switcher > .ab-agent-count > svg'), 'running delegation badge');
    assert.equal(f.w.document.querySelector('.ab-agent-switcher > .ab-agent-count').textContent.trim(), '1');
    const stats = `[data-session-statistics="${mobile ? 'mobile' : 'desktop'}"]`;
    await until(() => f.w.document.querySelector(stats)?.title.includes('12,000'), 'Session metering');
    await captureVisual(f.w, mobile ? 'delegation-toolbar-mobile' : 'delegation-toolbar-desktop');
  }
});

test('ordinary tool result cards render once during streaming, after the answer, and from history', async t => {
  const f = await mount(t, { presentations: [
    { title: 'Report ready', lines: ['  Original <preview>  '], link: { label: 'Open report', url: 'https://runtime.invalid/view' },
      review: { fields: [{ label: 'Report period', value: '  2026-11 <original>  ' }], prompt: 'unrecognized metadata' } },
    { title: 'Unsafe link', lines: ['The card still renders'], link: { label: 'Open', url: 'javascript:alert(1)' },
      review: { fields: [{ label: 'Invalid value', value: 'x'.repeat(501) }] } },
  ] });
  function verify(w) {
    const cards = w.document.querySelectorAll('[aria-label="Report ready"]');
    assert.equal(cards.length, 1);
    assert.equal(cards[0].querySelector('li').textContent, '  Original <preview>  ');
    assert.equal(cards[0].querySelector('preview, original, form'), null);
    assert.equal(cards[0].querySelector('a').href, 'https://runtime.invalid/view');
    assert.equal(cards[0].querySelector('dd').textContent, '  2026-11 <original>  ');
    assert.equal(w.document.querySelector('[aria-label="Unsafe link"]').querySelector('a, button'), null);
    return cards[0].querySelector('button');
  }
  await send(f, 'Generate a report');
  await until(() => f.w.document.querySelector('[aria-label="Report ready"]'), 'streaming card');
  assert.equal(verify(f.w).disabled, true);
  f.finishPresentation();
  await until(() => f.w.document.body.textContent.includes('新的串流回答'), 'final answer');
  await until(() => !verify(f.w).disabled, 'completed review button enabled');
  const reloaded = await mount(t, { savedHistory: [...f.history] });
  await until(() => reloaded.w.document.querySelector('[aria-label="Report ready"]'), 'history card');
  const button = verify(reloaded.w);
  assert.equal(button.textContent, '送交 AI 驗證');
  await captureVisual(reloaded.w, 'tool-result-card');
  const link = reloaded.w.document.querySelector('[aria-label="Report ready"] a');
  link.click();
  await until(() => reloaded.w.document.querySelector('#file-panel iframe[src="https://runtime.invalid/view"]'), 'card link uses the native preview');
  assert.equal(reloaded.w.document.querySelector('#file-panel iframe').getAttribute('sandbox').includes('allow-same-origin'), false);
  assert.equal(reloaded.calls.filter(call => call.path === '/api/messages/send').length, 0);
  button.click();
  await until(() => reloaded.calls.some(call => call.path === '/api/messages/send'), 'review sent to the existing chat endpoint');
  const [submission] = reloaded.calls.filter(call => call.path === '/api/messages/send');
  assert.equal(submission.body.sessionId, 'session-1');
  assert.match(submission.body.message, /唯讀工具/);
  assert.deepEqual(JSON.parse(submission.body.message.split('\n\n').at(-1)), {
    title: 'Report ready', fields: [{ label: 'Report period', value: '  2026-11 <original>  ' }],
  });
  const child = await mount(t, { readOnly: true, savedHistory: [...f.history] });
  await until(() => child.w.document.querySelector('[aria-label="Report ready"]'), 'read-only history card');
  assert.equal(verify(child.w), null);
  assert.equal([...f.calls, ...reloaded.calls].some(call => call.path.startsWith('/api/action-cards')), false);
  assert.deepEqual([...f.errors, ...reloaded.errors, ...child.errors], []);
});

for (const directFile of [false, true]) {
  test(`${directFile ? 'direct link_file' : 'delegated'} file cards render after delivery and reload without an assistant copy`, async t => {
    const f = await mount(t, { directFile, fileArtifact: { name: 'Worker plot.png', relativePath: 'plot.png', mimeType: 'image/png', sizeBytes: 10, downloadPath: '/api/files/f_verified' } });
    await send(f, '請產生圖片');
    const selector = '[aria-label="工具產出檔案"] .pi-artifact';
    await until(() => f.w.document.querySelector(selector), 'file from the tool event');
    const reloaded = await mount(t, { savedHistory: [...f.history] });
    await until(() => reloaded.w.document.querySelector(selector), 'restored file from history');
    for (const instance of [f, reloaded]) {
      const cards = instance.w.document.querySelectorAll(selector);
      assert.equal(cards.length, 1);
      assert.match(cards[0].textContent, /Worker plot\.png/);
      await until(() => instance.calls.some(call => call.path === '/api/files/path/plot.png'), 'preview downloads the verified path');
      assert.deepEqual(instance.errors, []);
    }
  });
}

test('native components render inside the existing ChatPage and submit exactly one existing Run request', async t => {
  const f = await mount(t); await send(f, '測試原版輸入框');
  await until(() => f.w.document.body.textContent.includes('新的串流回答'), 'stream result');
  const sent = f.calls.filter(call => call.path === '/api/messages/send');
  assert.equal(sent.length, 1); assert.equal(sent[0].body.message, '測試原版輸入框'); assert.equal(sent[0].body.sessionId, 'session-1'); assert.ok(sent[0].body.runId);
  assert.equal(sent[0].init.headers.Authorization, 'Bearer test-user-token'); assert.equal(f.w.document.querySelector('iframe'), null); assert.deepEqual(f.errors, []);
});
test('delegated sessions retain history and have no composer', async t => {
  const f = await mount(t, { readOnly: true }); assert.equal(f.w.document.querySelector('.chat-input-textarea'), null); assert.equal(f.w.document.querySelectorAll('[aria-label="委派工作"]').length,1); assert.ok(f.w.document.body.textContent.includes('此處供檢視執行結果')); assert.equal(f.w.document.body.textContent.includes('委派工作僅供檢視，請回到父對話繼續。'),false); assert.deepEqual(f.errors, []);
});

test('voice mode is explicit, limited to direct Sessions and does not start a Main Run', async t => {
  const f = await mount(t);
  const button = [...f.w.document.querySelectorAll('button[aria-label="即時語音"]')].find(item => !item.disabled);
  assert.ok(button);
  button.click();
  await until(() => f.w.document.querySelector('.ab-voice-inline [role="alert"]'), 'voice capability error');
  assert.equal(f.w.document.querySelector('.ab-voice-dialog'), null);
  assert.equal(f.calls.filter(call => call.path === '/api/voice/tickets').length, 0);
  assert.equal(f.calls.filter(call => call.path === '/api/messages/send').length, 0);
  assert.deepEqual(f.errors, []);
});

test('voice mode is disabled for delegated Sessions', async t => {
  const f = await mount(t, { readOnly: true });
  assert.equal(f.w.document.querySelector('button[aria-label="即時語音"]'), null);
});

for (const mobile of [false, true]) {
  test(`voice control sits beside the attachment button (${mobile ? 'mobile' : 'desktop'})`, async t => {
    const f = await mount(t, { mobile });
    const voice = f.w.document.querySelector('button[aria-label="即時語音"]');
    assert.ok(voice);
    assert.equal(f.w.document.querySelectorAll('button[aria-label="即時語音"]').length, 1);
    assert.ok(voice.closest('.chat-input-controls'));
    const attachment = voice.previousElementSibling;
    assert.equal(attachment?.tagName, 'BUTTON');
    assert.ok(['附加檔案', '附加文件', 'Attach files'].includes(attachment.title));
    const input = f.w.document.querySelector('.chat-input-shell input[type="file"]');
    let opened = false;
    input.click = () => { opened = true; };
    attachment.click();
    assert.equal(opened, true);
    assert.equal(voice.disabled, false);
    assert.deepEqual(f.errors, []);
  });
}

test('voice control stays disabled before a direct Session exists', async t => {
  const f = await mount(t, { empty: true });
  const voice = f.w.document.querySelector('button[aria-label="即時語音"]');
  assert.ok(voice);
  assert.equal(voice.disabled, true);
});

test('voice mode automatically streams speech and retains an interruption', async t => {
  const f = await mount(t), sent = [], nodes = [], sources = [];
  let stopped = false, connection;
  Object.defineProperty(f.w.navigator, 'mediaDevices', { value: {
    getUserMedia: async () => {
      const track = { stop: () => { stopped = true; }, addEventListener() {} };
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
  } });
  f.w.AudioContext = class {
    sampleRate = 48000; currentTime = 0; destination = {};
    audioWorklet = { addModule: async () => {} };
    async resume() {} async close() {}
    createMediaStreamSource() { return { connect() {} }; }
    createBuffer(_channels, length) { return { duration: length / 24000, getChannelData: () => new Float32Array(length) }; }
    createBufferSource() {
      const source = { connect() {}, start() { sources.push(source); }, stop() { source.onended?.(); } };
      return source;
    }
  };
  f.w.AudioWorkletNode = class {
    port = { onmessage: null, postMessage() {} };
    constructor() { nodes.push(this); }
    connect() {} disconnect() {}
  };
  f.w.WebSocket = class {
    static OPEN = 1;
    readyState = 0; bufferedAmount = 0;
    constructor(url) {
      connection = this; this.url = url;
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
    }
    send(value) {
      const event = JSON.parse(value); sent.push(event);
      if (event.type === 'authenticate') queueMicrotask(() => this.emit({ type: 'ready', displayName: 'Test', dataLocation: 'external', toolsAvailable: false }));
      if (event.type === 'end') queueMicrotask(() => {
        this.emit({ type: 'waiting', outputId: 'output' });
        this.emit({ type: 'audio', outputId: 'output', audio: 'AAE=' });
      });
    }
    emit(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
    close() { this.readyState = 3; }
  };
  const button = [...f.w.document.querySelectorAll('button[aria-label="即時語音"]')].find(item => !item.disabled);
  button.click();
  await until(() => f.w.document.querySelector('.ab-voice-inline')?.textContent.includes('聆聽中'), 'voice ready');
  assert.equal(f.w.document.querySelector('.ab-voice-dialog'), null);
  assert.ok(f.w.document.querySelector('.ab-voice-inline').textContent.includes('代理人主機以外'));
  await captureVisual(f.w, 'voice-active-desktop');
  const feed = (speech, count) => {
    for (let i = 0; i < count; i++) {
      const bytes = new ArrayBuffer(640), view = new DataView(bytes);
      for (let j = 0; j < 320; j++) view.setInt16(j * 2, speech ? 12000 : 0, true);
      nodes[0].port.onmessage({ data: { type: 'audio', bytes, reference: new ArrayBuffer(640) } });
    }
  };
  feed(true, 3);
  feed(false, 50);
  await until(() => sources.length === 1, 'voice audio playback');
  assert.equal(sent[0].type, 'authenticate');
  assert.equal(sent[1].type, 'start');
  assert.equal(sent.at(-1).type, 'end');
  assert.deepEqual(f.calls.find(call => call.path === '/api/voice/tickets').body, { sessionId: 'session-1', agentId: 'main' });
  feed(true, 5);
  feed(false, 10);
  assert.equal(sent.filter(event => event.type === 'interrupt').length, 0);
  connection.emit({ type: 'audio', outputId: 'output', audio: 'AAE=' });
  assert.equal(sources.length, 2, 'brief noise must not suppress the model response');
  feed(true, 8);
  feed(false, 50);
  assert.equal(sent.at(-1).type, 'interrupt');
  await until(() => f.w.document.querySelector('.ab-voice-inline')?.textContent.includes('等待前一輪'), 'interrupt buffering state');
  connection.emit({ type: 'audio', outputId: 'output', audio: 'AAE=' });
  assert.equal(sources.length, 2, 'late audio is not played');
  assert.equal(sent.filter(event => event.type === 'start').length, 1);
  connection.emit({ type: 'ready', displayName: 'Test', dataLocation: 'external', toolsAvailable: false });
  await until(() => sent.filter(event => event.type === 'start').length === 2, 'buffered interruption sent');
  assert.equal(sent.filter(event => event.type === 'end').length, 2);
  button.click();
  await until(() => stopped, 'microphone released');
  assert.deepEqual(f.errors, []);
});

test('voice can be cancelled while microphone permission is pending', async t => {
  const f = await mount(t);
  let resolveMicrophone, stopped = false;
  Object.defineProperty(f.w.navigator, 'mediaDevices', { value: {
    getUserMedia: () => new Promise(resolve => { resolveMicrophone = resolve; }),
  } });
  f.w.AudioContext = class {
    sampleRate = 48000;
    async resume() {} async close() {}
  };
  const button = f.w.document.querySelector('button[aria-label="即時語音"]');
  button.click();
  await until(() => button.getAttribute('aria-pressed') === 'true', 'voice connecting');
  button.click();
  await until(() => button.getAttribute('aria-pressed') === 'false', 'voice cancelled');
  resolveMicrophone({ getTracks: () => [{ stop: () => { stopped = true; } }] });
  await until(() => stopped, 'late microphone released');
  assert.equal(f.calls.some(call => call.path === '/api/voice/tickets'), false);
  assert.deepEqual(f.errors, []);
});

async function activateTestVoice(f, onStop, voiceOptions = {}) {
  let connection;
  const track = { stop: onStop, addEventListener() {} };
  Object.defineProperty(f.w.navigator, 'mediaDevices', { value: {
    getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }),
  } });
  f.w.AudioContext = class {
    sampleRate = 48000; destination = {};
    audioWorklet = { addModule: async () => {} };
    async resume() {} async close() {}
    createMediaStreamSource() { return { connect() {} }; }
  };
  f.w.AudioWorkletNode = class {
    port = { onmessage: null, postMessage() {} };
    constructor() { f.w.testVoiceNode = this; }
    connect() {} disconnect() {}
  };
  f.w.WebSocket = class {
    static OPEN = 1;
    readyState = 0; bufferedAmount = 0;
    constructor() { connection = this; queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
    send(value) {
      if (JSON.parse(value).type === 'authenticate') queueMicrotask(() => this.onmessage?.({
        data: JSON.stringify({ type: 'ready', displayName: 'Test', dataLocation: 'external', toolsAvailable: false, ...voiceOptions }),
      }));
    }
    close() { this.readyState = 3; }
  };
  f.w.document.querySelector('button[aria-label="即時語音"]').click();
  await until(() => f.w.document.querySelector('.ab-voice-inline')?.textContent.includes('聆聽中'), 'voice ready');
  return connection;
}

test('voice rejects an unsupported legacy service mode', async t => {
  const f = await mount(t);
  const connection = await activateTestVoice(f, () => {});
  connection.onmessage({ data: JSON.stringify({
    type: 'ready', displayName: 'Test', dataLocation: 'local', toolsAvailable: true, toolMode: 'delegation',
  }) });
  await until(() => f.w.document.querySelector('.ab-voice-inline')?.textContent.includes('語音服務模式不相容'), 'incompatible mode');
  assert.deepEqual(f.errors, []);
});

test('voice errors do not claim a pending delegation is still processing', async t => {
  const f = await mount(t);
  const connection = await activateTestVoice(f, () => {});
  connection.onmessage({ data: JSON.stringify({ type: 'tool_status', status: 'running' }) });
  connection.onmessage({ data: JSON.stringify({ type: 'error', message: '語音服務連線錯誤' }) });
  await until(() => f.w.document.querySelector('.ab-voice-inline')?.textContent.includes('代理人任務狀態待確認'), 'uncertain delegation');
  assert.equal(f.w.document.querySelector('.ab-voice-inline').textContent.includes('代理人處理中'), false);
  assert.deepEqual(f.errors, []);
});

test('completed voice task refreshes the current chat history', async t => {
  const f = await mount(t);
  const connection = await activateTestVoice(f, () => {});
  f.w.testVoiceHistory = true;
  connection.onmessage({ data: JSON.stringify({ type: 'tool_status', status: 'done' }) });
  await until(() => f.w.document.body.textContent.includes('代理人實際結果'), 'voice task history');
  assert.ok(f.w.document.body.textContent.includes('語音任務'));
  assert.deepEqual(f.errors, []);
});

test('failed voice task displays the error and refreshes the current chat', async t => {
  const f = await mount(t);
  const connection = await activateTestVoice(f, () => {});
  f.w.testVoiceHistory = true;
  connection.onmessage({ data: JSON.stringify({ type: 'tool_status', status: 'error', message: '目前代理人的模型服務發生錯誤，請檢查模型服務設定' }) });
  await until(() => f.w.document.querySelector('.ab-voice-inline')?.textContent.includes('模型服務發生錯誤'), 'voice task failure');
  await until(() => f.w.document.body.textContent.includes('語音任務'), 'failed voice task history');
  assert.deepEqual(f.errors, []);
});

test('voice status distinguishes an unanswered turn from the selected agent result', async t => {
  const f = await mount(t);
  const connection = await activateTestVoice(f, () => {}, { toolsAvailable: true, turnMode: 'client-live' });
  const feed = (speech, count) => {
    for (let i = 0; i < count; i++) {
      const bytes = new ArrayBuffer(640), view = new DataView(bytes);
      for (let j = 0; j < 320; j++) view.setInt16(j * 2, speech ? 12000 : 0, true);
      f.w.testVoiceNode.port.onmessage({ data: { type: 'audio', bytes, reference: new ArrayBuffer(640) } });
    }
  };
  feed(true, 3);
  await until(() => f.w.document.querySelector('.ab-voice-inline')?.textContent.includes('尚未呼叫所選代理人'), 'agent not yet called');
  connection.onmessage({ data: JSON.stringify({ type: 'tool_status', status: 'running' }) });
  await until(() => f.w.document.querySelector('.ab-voice-inline')?.textContent.includes('代理人處理中'), 'agent running');
  feed(false, 30);
  feed(true, 8);
  assert.ok(f.w.document.querySelector('.ab-voice-inline').textContent.includes('代理人處理中'));
  connection.onmessage({ data: JSON.stringify({ type: 'tool_status', status: 'done' }) });
  await until(() => f.w.document.querySelector('.ab-voice-inline')?.textContent.includes('代理人已完成'), 'agent completed');
  feed(false, 30);
  feed(true, 8);
  await until(() => f.w.document.querySelector('.ab-voice-inline')?.textContent.includes('尚未呼叫所選代理人'), 'new turn resets agent status');
  assert.deepEqual(f.errors, []);
});

test('paused selected agent is shown and chat history is refreshed', async t => {
  const f = await mount(t);
  const connection = await activateTestVoice(f, () => {});
  f.w.testVoiceHistory = true;
  connection.onmessage({ data: JSON.stringify({ type: 'tool_status', status: 'needs_confirmation', message: '代理人已暫停，請確認是否繼續' }) });
  await until(() => f.w.document.querySelector('.ab-voice-inline')?.textContent.includes('代理人已暫停'), 'paused voice task');
  await until(() => f.w.document.body.textContent.includes('語音任務'), 'paused voice task history');
  assert.deepEqual(f.errors, []);
});

test('switching Sessions releases an active microphone', async t => {
  const f = await mount(t, { withChild: true });
  let stopped = false;
  await activateTestVoice(f, () => { stopped = true; });
  const sessions = await (await f.w.testPlatformFetch('/pi-native-api/sessions')).json();
  const child = sessions.sessions.find(row => row.platformAgentId === 'worker');
  f.w.dispatchEvent(new f.w.CustomEvent('pi-workspace:select', { detail: { id: child.id } }));
  await until(() => stopped, 'microphone released after Session switch');
  assert.equal(f.w.document.querySelector('button[aria-label="即時語音"]'), null);
  assert.deepEqual(f.errors, []);
});

test('active voice status stays within the mobile composer', async t => {
  const f = await mount(t, { mobile: true });
  let stopped = false;
  await activateTestVoice(f, () => { stopped = true; });
  const status = f.w.document.querySelector('.ab-voice-inline');
  assert.ok(status.closest('.chat-input-controls'));
  assert.equal(f.w.document.querySelector('[role="dialog"]'), null);
  await captureVisual(f.w, 'voice-active-mobile');
  f.w.document.querySelector('button[aria-label="即時語音"]').click();
  await until(() => stopped, 'mobile microphone released');
  assert.deepEqual(f.errors, []);
});

test('disabling the chat composer stops active voice capture', async t => {
  const f = await mount(t);
  let stopped = false;
  await activateTestVoice(f, () => { stopped = true; });
  f.w.document.querySelector('.chat-input-shell').disabled = true;
  await until(() => stopped, 'microphone released after composer was disabled');
  assert.ok(f.w.document.querySelector('.ab-voice-inline [role="alert"]').textContent.includes('語音已停止'));
  assert.deepEqual(f.errors, []);
});

test('voice session expiry releases the microphone and explains reconnection', async t => {
  const f = await mount(t);
  let stopped = false;
  const connection = await activateTestVoice(f, () => { stopped = true; });
  connection.onclose({ code: 1000, reason: 'Voice session expired' });
  await until(() => stopped, 'microphone released after voice expiry');
  await until(() => f.w.document.querySelector('.ab-voice-inline [role="alert"]'), 'voice expiry message');
  assert.ok(f.w.document.querySelector('.ab-voice-inline [role="alert"]').textContent.includes('請重新開啟'));
  assert.deepEqual(f.errors, []);
});

test('Agent Bot settings keep original sections and apply real workspace preferences', async t => {
  const f=await mount(t);
  f.w.document.querySelector('button[aria-label="設定"]').click();
  await until(()=>f.w.document.querySelector('.ab-settings-dialog'),'settings dialog');
  const panel=f.w.document.querySelector('.ab-settings-dialog');
  assert.deepEqual([...panel.querySelectorAll('.ab-settings-nav>button')].map(button=>button.textContent.replace(/\s/g,'')),['一般','模型','技能','代理人','套件','MCP','帳號']);
  const enter=panel.querySelector('#ab-send-mode');enter.value='ctrlEnter';enter.dispatchEvent(new f.w.Event('change',{bubbles:true}));
  const files=panel.querySelector('#ab-files-placement');files.value='tab';files.dispatchEvent(new f.w.Event('change',{bubbles:true}));
  assert.equal(f.w.localStorage.getItem('pi-chat:alice:pi-enter-send-mode'),'ctrlEnter');
  assert.equal(f.w.localStorage.getItem('pi-chat:alice:pi-web:sidebar-files-placement'),'tab');
  const settingsButton=text=>[...panel.querySelectorAll('.ab-settings-nav>button')].find(button=>button.textContent.trim()===text);
  settingsButton('模型').click();await until(()=>panel.textContent.includes('實際模型'),'actual model settings');
  settingsButton('技能').click();await until(()=>panel.textContent.includes('report')&&panel.textContent.includes('/review'),'actual skills settings');
  const calls=f.calls.length;settingsButton('MCP').click();await until(()=>panel.textContent.includes('尚未開放'),'placeholder');
  assert.equal(f.calls.slice(calls).some(call=>/mcp|plugins|packages/.test(call.path)),false);
  panel.dispatchEvent(new f.w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await until(()=>!f.w.document.querySelector('.ab-settings-dialog'),'closed settings');
  assert.deepEqual(f.errors,[]);
});

test('desktop and mobile workspace visual fixtures', {skip:!process.env.AGENT_BOT_VISUAL_ROOT}, async t => {
  const desktop=await mount(t,{metering:true,canSchedule:true});await until(()=>desktop.w.document.querySelector('[data-session-statistics="desktop"]')?.title.includes('12,000'),'desktop metering');await captureVisual(desktop.w,'chat-desktop');
  desktop.w.document.querySelector('button[aria-label="設定"]').click();await until(()=>desktop.w.document.querySelector('.ab-settings-dialog'),'desktop settings');await captureVisual(desktop.w,'settings-desktop');
  const mobile=await mount(t,{mobile:true,metering:true,canSchedule:true});await until(()=>mobile.w.document.querySelector('[data-session-statistics="mobile"]')?.title.includes('12,000'),'mobile metering');await captureVisual(mobile.w,'chat-mobile');
  mobile.w.document.querySelector('[data-mobile-toolbar-more="true"]').click();await until(()=>mobile.w.document.querySelector('#mobile-toolbar-actions .ab-chat-controls'),'more toolbar');await captureVisual(mobile.w,'chat-mobile-tools');mobile.w.document.querySelector('[data-mobile-toolbar-more="true"]').click();
  mobile.w.document.querySelector('button[aria-label="設定"]').click();await until(()=>mobile.w.document.querySelector('.ab-settings-dialog'),'mobile settings');await captureVisual(mobile.w,'settings-mobile');
  const empty=await mount(t,{empty:true});await captureVisual(empty.w,'chat-empty');
  const delegated=await mount(t,{withChild:true,entry:'/chat?agent=worker&session=child-1',metering:true,canSchedule:true});await until(()=>delegated.w.document.querySelector('[data-session-statistics="desktop"]')?.title.includes('12,000'),'delegated metering');await captureVisual(delegated.w,'chat-delegated');
});

test('new workspace uses Agent Bot branding and keeps its original composer',async t=>{
  const f=await mount(t,{empty:true});assert.ok(f.w.document.querySelector('.chat-input-textarea'));assert.equal(f.w.document.querySelector('.new-session-logo').getAttribute('src'),'/agent-bot.svg');assert.equal(f.w.document.body.textContent.includes('Pi Web'),false);assert.match(f.w.document.title,/Agent Bot/);assert.deepEqual(f.errors,[]);
});

test('account settings reuse the authenticated password endpoint without creating a conversation', async t => {
  const f=await mount(t,{manual:true});f.w.document.querySelector('button[aria-label="帳號設定"]').click();
  await until(()=>f.w.document.querySelector('#ab-current-password'),'account password form');
  for(const [id,value]of [['ab-current-password','old-password'],['ab-new-password','new-password'],['ab-repeat-password','new-password']]){
    const input=f.w.document.getElementById(id);Object.getOwnPropertyDescriptor(f.w.HTMLInputElement.prototype,'value').set.call(input,value);input.dispatchEvent(new f.w.Event('input',{bubbles:true}));
  }
  await sleep(30);f.w.document.querySelector('.ab-password-form').dispatchEvent(new f.w.Event('submit',{bubbles:true,cancelable:true}));
  await until(()=>f.w.document.body.textContent.includes('密碼已更新'),'password updated');
  const call=f.calls.find(call=>call.path==='/api/members/auth/me/password');assert.equal(call.init.headers.Authorization,'Bearer test-user-token');assert.deepEqual(call.body,{currentPassword:'old-password',newPassword:'new-password'});
  assert.equal(f.calls.some(call=>call.path==='/api/messages/send'),false);assert.deepEqual(f.errors,[]);
});
test('disabled fork, edit, clone and side commands never reach the Agent', async t => {
  const f = await mount(t);
  for (const command of ['/fork', '/edit', '/clone', '/side']) { await send(f, command); await until(() => f.w.document.querySelector('.chat-input-textarea').value === command, 'blocked draft restored'); }
  assert.equal(f.calls.filter(call => call.path === '/api/messages/send').length, 0); assert.ok(f.w.document.body.textContent.includes('目前停用分支')); assert.deepEqual(f.errors, []);
});
test('native Stop controls the same platform Run', async t => {
  const f = await mount(t, { hold: true }); await send(f, '長時間工作');
  await until(() => f.calls.some(call => call.path === '/api/messages/send'), 'active run');
  await until(() => [...f.w.document.querySelectorAll('button')].some(button => button.textContent.trim() === '停止'), 'native Stop');
  [...f.w.document.querySelectorAll('button')].find(button => button.textContent.trim() === '停止').click();
  await until(() => f.calls.some(call => call.path === '/api/messages/abort'), 'abort request');
  assert.equal(f.calls.find(call => call.path === '/api/messages/abort').body.runId, f.calls.find(call => call.path === '/api/messages/send').body.runId); assert.deepEqual(f.errors, []);
});
test('generated image file cards still read through the authenticated user file API', async t => {
  const history = '```file-card\n{"name":"plot.png","relativePath":"plot.png","mimeType":"image/png","sizeBytes":10}\n```';
  const f = await mount(t, { history }); await until(() => f.w.document.querySelector('img[alt="plot.png"]'), 'inline generated image');
  assert.equal(f.calls.find(call => call.path === '/api/files/path/plot.png').init.headers.Authorization, 'Bearer test-user-token'); assert.deepEqual(f.errors, []);
});
test('native pasted image uploads to user storage before sending its fileRef', async t => {
  const f = await mount(t); const input = await type(f, '看這張圖片');
  const file = new f.w.File([new Uint8Array([137, 80, 78, 71])], 'paste.png', { type: 'image/png' });
  const paste = new f.w.Event('paste', { bubbles: true, cancelable: true }); Object.defineProperty(paste, 'clipboardData', { value: { items: [{ type: 'image/png', getAsFile: () => file }] } }); input.dispatchEvent(paste);
  await until(() => f.w.document.querySelector('img[src^="blob:"]'), 'pasted image');
  input.dispatchEvent(new f.w.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
  await until(() => f.calls.some(call => call.path === '/api/messages/send'), 'image dispatched');
  const upload = f.calls.findIndex(call => call.path === '/api/files/upload'), sent = f.calls.findIndex(call => call.path === '/api/messages/send'); assert.ok(upload >= 0 && upload < sent);
  assert.equal(f.calls[sent].body.fileRefs[0].storageDomainId, 'shared-main'); assert.equal(f.calls[sent].body.attachmentIds, undefined); assert.deepEqual(f.errors, []);
});
test('failed image uploads restore the native draft without starting a Run', async t => {
  const f = await mount(t, { failUpload: true }); const input = await type(f, '保留圖片與問題');
  const file = new f.w.File([new Uint8Array([137, 80, 78, 71])], 'paste.png', { type: 'image/png' });
  const paste = new f.w.Event('paste', { bubbles: true, cancelable: true }); Object.defineProperty(paste, 'clipboardData', { value: { items: [{ type: 'image/png', getAsFile: () => file }] } }); input.dispatchEvent(paste);
  await until(() => f.w.document.querySelector('img[src^="blob:"]'), 'pasted image');
  input.dispatchEvent(new f.w.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
  await until(() => f.w.document.body.textContent.includes('儲存服務無法寫入'), 'upload rejection');
  assert.equal(f.calls.filter(call => call.path === '/api/messages/send').length, 0); assert.equal(f.w.document.querySelector('.chat-input-textarea').value, '保留圖片與問題'); assert.ok(f.w.document.querySelector('img[src^="data:image/png"]')); assert.deepEqual(f.errors.filter(error=>!error.startsWith('Failed to send message')), []);
});
test('native compact command retains custom instructions on the existing compaction route', async t => {
  const f = await mount(t); await send(f, '/compact 保留檔案與委派狀態');
  await until(() => f.calls.some(call => call.path === '/api/messages/compact'), 'compaction dispatch');
  const call = f.calls.find(call => call.path === '/api/messages/compact');
  assert.equal(call.body.customInstructions, '保留檔案與委派狀態'); assert.equal(call.body.sessionId, 'session-1'); assert.ok(call.body.runId); assert.equal(f.calls.filter(call => call.path === '/api/messages/send').length, 0); assert.deepEqual(f.errors, []);
});
test('A2A delegation progress remains visible through the original ChatPage stream parser', async t => {
  const f = await mount(t, { hold: true, delegationProgress: true }); await send(f, '委派分析');
  await until(() => f.w.document.body.textContent.includes('遠端處理進度：正在分析資料'), 'delegation progress');
  assert.deepEqual(f.errors, []);
  [...f.w.document.querySelectorAll('button')].find(button => button.textContent.trim() === '停止').click();
  await until(() => f.calls.some(call => call.path === '/api/messages/abort'), 'stop test run');
});
test('the complete original workspace includes its session sidebar and file panel',async t=>{
  const f=await mount(t);assert.ok(f.w.document.querySelector('#session-sidebar'));assert.ok(f.w.document.querySelector('#file-panel'));assert.ok(f.calls.some(call=>call.path==='/api/files/directory'));assert.equal(f.w.document.querySelector('iframe'),null);assert.deepEqual(f.errors,[]);
});
test('website links open in the original right panel with an isolated interactive frame',async t=>{
  const f=await mount(t,{history:'[互動網站](https://dashboard.example.com/live)'});
  await until(()=>[...f.w.document.querySelectorAll('a')].some(a=>a.textContent==='互動網站'),'website link');
  [...f.w.document.querySelectorAll('a')].find(a=>a.textContent==='互動網站').click();
  await until(()=>f.w.document.querySelector('iframe[src="https://dashboard.example.com/live"]'),'interactive preview');
  const frame=f.w.document.querySelector('iframe[src="https://dashboard.example.com/live"]');assert.ok(f.w.document.querySelector('#file-panel').contains(frame));assert.ok(!frame.getAttribute('sandbox').includes('allow-same-origin'));assert.equal(frame.getAttribute('referrerpolicy'),'no-referrer');assert.deepEqual(f.errors,[]);
});
test('standalone iframe markup in an AI reply opens the same isolated preview only after a click', async t => {
  const f = await mount(t, { history: '<iframe src="https://dashboard.example.com/live" allow="camera" sandbox="allow-same-origin"></iframe>' });
  const link = () => [...f.w.document.querySelectorAll('a')].find(a => a.textContent.includes('開啟互動網站'));
  await until(link, 'iframe reply link');
  assert.equal(f.w.document.querySelector('iframe'), null);
  link().click();
  await until(() => f.w.document.querySelector('#file-panel iframe[src="https://dashboard.example.com/live"]'), 'isolated preview');
  const frame = f.w.document.querySelector('#file-panel iframe');
  assert.equal(frame.getAttribute('sandbox').includes('allow-same-origin'), false);
  assert.match(frame.getAttribute('allow'), /camera 'none'/);
  assert.deepEqual(f.errors, []);
});
test('HTML file artifacts open the native sandbox viewer with owner authentication',async t=>{
  const f=await mount(t,{history:'```file-card\n{"name":"report.html","relativePath":"report.html","mimeType":"text/html","sizeBytes":50}\n```'});
  await until(()=>[...f.w.document.querySelectorAll('.pi-artifact button')].some(b=>b.textContent.includes('report.html')),'HTML artifact');
  [...f.w.document.querySelectorAll('.pi-artifact button')].find(b=>b.textContent.includes('report.html')).click();
  await until(()=>f.w.document.querySelector('#file-panel iframe[srcdoc]'),'HTML panel');
  assert.ok(!f.w.document.querySelector('#file-panel iframe[srcdoc]').getAttribute('sandbox').includes('allow-same-origin'));assert.ok(f.calls.some(call=>call.path==='/api/files/path/report.html'&&call.init.headers.Authorization==='Bearer test-user-token'));assert.deepEqual(f.errors,[]);
});
test('A2A child records link to their parent and remain read-only in the complete workspace',async t=>{
  const f=await mount(t,{withChild:true});const data=await(await f.w.testPlatformFetch('/pi-native-api/sessions')).json(),parent=data.sessions.find(row=>row.platformAgentId==='main'),child=data.sessions.find(row=>row.platformAgentId==='worker');
  assert.equal(child.relation.parentSessionId,parent.id);
  f.w.dispatchEvent(new f.w.CustomEvent('pi-workspace:select',{detail:{id:child.id}}));await until(()=>!f.w.document.querySelector('.chat-input-textarea'),'child read-only');
  const denied=await f.w.testPlatformFetch('/pi-native-api/agent/'+child.id,{method:'POST',body:JSON.stringify({type:'prompt',message:'不應執行'})});assert.equal(denied.status,403);assert.equal(f.calls.filter(call=>call.path==='/api/messages/send').length,0);assert.deepEqual(f.errors,[]);
});

test('voice A2A child links back to the chat where voice was opened', async t => {
  const f = await mount(t, { withChild: true, voiceChild: true, entry: '/chat?agent=worker&session=child-1' });
  await until(() => f.w.document.querySelector('[aria-label="委派工作"] button'), 'voice child parent link');
  f.w.document.querySelector('[aria-label="委派工作"] button').click();
  await until(() => f.w.document.body.textContent.includes('歷史問題') && f.w.document.querySelector('.chat-input-textarea'), 'chat opened');
  assert.equal(f.w.document.querySelector('[aria-label="選擇代理人"]').value, 'main');
  assert.deepEqual(f.errors, []);
});

test('platform controls share the native toolbar and retain analysis and schedule permissions',async t=>{
  const f=await mount(t,{canSchedule:true});
  const controls=f.w.document.querySelector('.ab-chat-controls');assert.ok(controls.previousElementSibling.classList.contains('ab-native-chat-actions'));
  assert.equal(f.w.document.querySelector('.pi-platform-toolbar'),null);
  assert.ok(controls.querySelector('[aria-label="選擇代理人"]'));assert.ok(controls.querySelector('[aria-label="任務排程"]'));
  await until(()=>!controls.querySelector('[aria-label="分析目前對話"]').disabled,'analysis enabled');controls.querySelector('[aria-label="分析目前對話"]').click();
  await until(()=>f.calls.some(call=>call.path==='/api/sessions/session-1/analyze'),'analysis request');
  assert.equal(f.calls.some(call=>call.path==='/api/messages/send'),false);assert.deepEqual(f.errors,[]);
});

test('opening a delegated Session directly can return to its parent in another Agent workspace',async t=>{
  const f=await mount(t,{withChild:true,entry:'/chat?agent=worker&session=child-1'});
  assert.equal(f.w.document.querySelector('[aria-label="選擇代理人"]').value,'worker');assert.equal(f.w.document.querySelector('.chat-input-textarea'),null);
  await until(()=>f.w.document.querySelector('[aria-label="委派工作"] button'),'parent link');f.w.document.querySelector('[aria-label="委派工作"] button').click();
  await until(()=>f.w.document.body.textContent.includes('歷史問題')&&f.w.document.querySelector('.chat-input-textarea'),'parent opened');
  assert.equal(new URLSearchParams(f.w.location.search).get('agent'),'main');assert.equal(new URLSearchParams(f.w.location.search).get('session'),'bWFpbg.session-1');
  assert.equal(f.w.document.querySelector('[aria-label="委派工作"]'),null);
  assert.equal(f.calls.some(call=>call.path==='/api/messages/send'||call.path==='/api/sessions'&&call.init.method==='POST'),false);assert.deepEqual(f.errors,[]);
});

async function showPlatformControls(f){await until(()=>f.w.document.querySelector('.ab-chat-controls,[data-mobile-toolbar-more]'),'toolbar ready');if(!f.w.document.querySelector('.ab-chat-controls'))f.w.document.querySelector('[data-mobile-toolbar-more]').click();await until(()=>f.w.document.querySelector('.ab-chat-controls'),'toolbar controls')}
async function openAnalysis(f){await showPlatformControls(f);const button=f.w.document.querySelector('[aria-label="分析目前對話"]');await until(()=>!button.disabled,'analysis control');button.click();await until(()=>f.w.document.querySelector('.ab-insight-dialog'),'analysis dialog');return f.w.document.querySelector('.ab-insight-dialog')}
async function openSchedule(f){await showPlatformControls(f);f.w.document.querySelector('[aria-label="任務排程"]').click();await until(()=>f.w.document.querySelector('.ab-schedule-row,.ab-scheduler-message'),'schedule loaded');return f.w.document.querySelector('.ab-scheduler-dialog')}
const dialogButton=(panel,label)=>[...panel.querySelectorAll('button')].find(button=>button.textContent.trim()===label);
function inputValue(f,id,value){const input=f.w.document.getElementById(id);assert.ok(input,id);const prototype=input.tagName==='TEXTAREA'?f.w.HTMLTextAreaElement.prototype:input.tagName==='SELECT'?f.w.HTMLSelectElement.prototype:f.w.HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(prototype,'value').set.call(input,value);input.dispatchEvent(new f.w.Event(input.tagName==='SELECT'?'change':'input',{bubbles:true}));}

test('analysis progress stays in a body dialog and reopening an active analysis never sends another request',async t=>{
  const f=await mount(t,{analysisHold:true});let panel=await openAnalysis(f);await until(()=>panel.textContent.includes('分析測試對話'),'analysis progress');
  assert.equal(panel.parentElement.parentElement,f.w.document.body);assert.equal(f.w.document.querySelector('.pi-workspace-notice'),null);assert.equal(panel.getAttribute('aria-modal'),'true');assert.ok(panel.querySelector('.ab-pane-source').textContent.includes('既有對話'));
  await captureVisual(f.w,'analysis-progress');panel.dispatchEvent(new f.w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await until(()=>!f.w.document.querySelector('.ab-insight-dialog'),'closed analysis');
  panel=await openAnalysis(f);assert.equal(f.calls.filter(call=>call.path.endsWith('/analyze')).length,1);f.w.finishAnalysis();await until(()=>panel.textContent.includes('有效問法'),'analysis result');
  assert.equal(f.w.document.querySelector('.pi-workspace-notice'),null);await captureVisual(f.w,'analysis-desktop');assert.deepEqual(f.errors,[]);
});

test('analysis failures and retries remain inside the same workspace dialog',async t=>{
  const f=await mount(t,{analysisFailure:true});const panel=await openAnalysis(f);await until(()=>panel.querySelector('[role="alert"]')?.textContent.includes('分析服務暫時無法使用'),'analysis failure');
  assert.equal(f.w.document.querySelector('.pi-workspace-notice'),null);f.w.testAnalysisFailure=false;dialogButton(panel,'重試分析').click();await until(()=>panel.textContent.includes('有效問法'),'retried analysis');
  assert.equal(f.calls.filter(call=>call.path.endsWith('/analyze')).length,2);assert.equal(f.calls.some(call=>call.path==='/api/messages/send'),false);assert.deepEqual(f.errors,[]);
});

test('publishing an analysis keeps failures in the dialog and uses the analyzed Session',async t=>{
  const f=await mount(t,{publishFailure:true,mobile:true});const panel=await openAnalysis(f);await until(()=>panel.textContent.includes('公開到排行榜'),'analysis ready');await captureVisual(f.w,'analysis-mobile');
  dialogButton(panel,'公開到排行榜').click();await until(()=>panel.querySelector('[role="alert"]')?.textContent.includes('無法更新公開狀態'),'publish failure');assert.equal(f.w.document.querySelector('.pi-workspace-notice'),null);
  f.w.testPublishFailure=false;dialogButton(panel,'僅自己').click();await until(()=>!f.w.document.querySelector('.ab-insight-dialog'),'published');
  const requests=f.calls.filter(call=>call.path.endsWith('/analyze/publish'));assert.deepEqual(requests.map(call=>call.body.status),['public','private']);assert.ok(requests.every(call=>call.path==='/api/sessions/session-1/analyze/publish'));assert.deepEqual(f.errors,[]);
});

test('scheduler shares workspace dialog styling and retains status, trigger, history and confirmed deletion',async t=>{
  const f=await mount(t,{canSchedule:true});const panel=await openSchedule(f);assert.equal(panel.parentElement.parentElement,f.w.document.body);await captureVisual(f.w,'schedule-desktop');
  panel.querySelector('[aria-label="暫停"]').click();await until(()=>panel.querySelector('[aria-label="恢復"]'),'paused');assert.deepEqual(f.calls.find(call=>call.path.endsWith('/status')).body,{status:'paused'});
  panel.querySelector('[aria-label="立即執行"]').click();await until(()=>panel.textContent.includes('已觸發執行'),'triggered');
  panel.querySelector('[aria-label="執行記錄"]').click();await until(()=>panel.querySelector('.ab-schedule-run'),'run history');panel.querySelector('.ab-schedule-run>button').click();await until(()=>panel.textContent.includes('reports/daily-summary.md'),'run output');await captureVisual(f.w,'schedule-runs');
  dialogButton(panel,'返回清單').click();await until(()=>panel.querySelector('[aria-label="刪除排程"]'),'back to list');panel.querySelector('[aria-label="刪除排程"]').click();assert.equal(f.calls.some(call=>call.path==='/api/tasks/task-1'&&call.init.method==='DELETE'),false);
  await until(()=>dialogButton(panel,'確認刪除'),'delete confirmation');dialogButton(panel,'確認刪除').click();await until(()=>!panel.querySelector('.ab-schedule-row'),'deleted');assert.equal(f.calls.filter(call=>call.path==='/api/tasks/task-1'&&call.init.method==='DELETE').length,1);assert.deepEqual(f.errors,[]);
});

test('scheduler create form keeps Cron, once and manual payloads on the existing task API',async t=>{
  const f=await mount(t,{canSchedule:true,mobile:true});const panel=await openSchedule(f);await captureVisual(f.w,'schedule-mobile');
  for(const type of ['cron','once','manual']){
    dialogButton(panel,'新增排程').click();await until(()=>f.w.document.getElementById('ab-schedule-prompt'),'create form');assert.equal(f.w.document.getElementById('ab-schedule-agent').value,'main');
    inputValue(f,'ab-schedule-prompt','定期整理工作檔案');inputValue(f,'ab-schedule-type',type);await sleep(30);
    if(type==='once'){inputValue(f,'ab-schedule-once','2026-12-02T09:30');await sleep(30)}
    if(type==='cron')await captureVisual(f.w,'schedule-create-mobile');
    panel.querySelector('form').dispatchEvent(new f.w.Event('submit',{bubbles:true,cancelable:true}));await until(()=>!panel.querySelector('form'),'task created');
    const body=f.calls.filter(call=>call.path==='/api/tasks'&&call.init.method==='POST').at(-1).body;assert.equal(body.agentId,'main');assert.equal(body.prompt,'定期整理工作檔案');assert.equal(body.scheduleType,type);
    if(type==='cron')assert.equal(body.scheduleCron,'0 9 * * *');else assert.equal(body.scheduleCron,undefined);
    if(type==='once')assert.equal(body.runAt,new Date('2026-12-02T09:30').toISOString());else assert.equal(body.runAt,undefined);
  }
  assert.equal(f.calls.some(call=>call.path==='/api/messages/send'||call.path==='/api/sessions'&&call.init.method==='POST'),false);assert.deepEqual(f.errors,[]);
});

test('scheduler load failures stay inside its dialog and can be retried',async t=>{
  const f=await mount(t,{canSchedule:true,scheduleFailure:true});const panel=await openSchedule(f);await until(()=>panel.querySelector('[role="alert"]')?.textContent.includes('無法讀取排程服務'),'schedule error');assert.equal(f.w.document.querySelector('.pi-workspace-notice'),null);
  f.w.testScheduleFailure=false;panel.querySelector('[aria-label="重新整理排程"]').click();await until(()=>panel.querySelector('.ab-schedule-row'),'schedule recovered');assert.deepEqual(f.errors,[]);
});

test('a missing parent reports an error while keeping the delegated Session read-only',async t=>{
  const f=await mount(t,{withChild:true,entry:'/chat?agent=worker&session=child-1'});f.w.testMissingParent=true;
  await until(()=>f.w.document.querySelector('[aria-label="委派工作"] button'),'parent link');f.w.document.querySelector('[aria-label="委派工作"] button').click();
  await until(()=>f.w.document.body.textContent.includes('父對話已不存在或無法存取'),'missing parent feedback');assert.equal(f.w.document.querySelector('.chat-input-textarea'),null);assert.equal(f.calls.some(call=>call.path==='/api/messages/send'),false);assert.deepEqual(f.errors,[]);
});

test('delegated usage appears in the toolbar before opening the statistics panel and includes cache writes',async t=>{
  const f=await mount(t,{withChild:true,entry:'/chat?agent=worker&session=child-1',metering:true});
  await until(()=>f.w.document.querySelector('[data-session-statistics="desktop"]')?.title.includes('12,000'),'toolbar usage');
  const button=f.w.document.querySelector('[data-session-statistics="desktop"]');assert.ok(button.textContent.includes('49%'));
  const response=await f.w.testPlatformFetch('/pi-native-api/agent/d29ya2Vy.child-1',{method:'POST',body:JSON.stringify({type:'get_session_stats'})});
  const result=await response.json();assert.equal(result.data.tokens.total,17700);assert.equal(result.data.tokens.cacheWrite,400);
  button.click();await until(()=>f.w.document.body.textContent.includes('17,700'),'detailed usage');assert.deepEqual(f.errors,[]);
});

test('unknown context is not calculated from cumulative token usage',async t=>{
  const f=await mount(t,{metering:true,noContext:true});
  await until(()=>f.w.document.querySelector('[data-session-statistics="desktop"]')?.title.includes('12,000'),'stored usage');
  const response=await f.w.testPlatformFetch('/pi-native-api/agent/bWFpbg.session-1',{method:'POST',body:JSON.stringify({type:'get_state'})});const result=await response.json();assert.equal(result.data.contextUsage,null);
  assert.equal(f.w.document.querySelector('[data-session-statistics="desktop"]').textContent.includes('%'),false);assert.deepEqual(f.errors,[]);
});

test('mobile platform controls live in the native more toolbar',async t=>{
  const f=await mount(t,{mobile:true,canSchedule:true});f.w.document.querySelector('[data-mobile-toolbar-more="true"]').click();
  await until(()=>f.w.document.querySelector('#mobile-toolbar-actions .ab-chat-controls'),'mobile controls');assert.equal(f.w.document.querySelector('.pi-platform-toolbar'),null);
  assert.ok(f.w.document.querySelector('#mobile-toolbar-actions [aria-label="選擇代理人"]'));assert.deepEqual(f.errors,[]);
});
test('pins, names, archives and workspace root validation use the current platform owner',async t=>{
  const f=await mount(t),id='bWFpbg.session-1';
  assert.equal((await f.w.testPlatformFetch('/pi-native-api/sessions/'+id,{method:'PATCH',body:JSON.stringify({name:'重新命名'})})).status,200);
  const saved=await(await f.w.testPlatformFetch('/pi-native-api/sessions/ui-state',{method:'POST',body:JSON.stringify({action:'set',ids:[id],pinned:true})})).json();assert.ok(saved.state.sessions[id].pinnedAt);
  const rows=await(await f.w.testPlatformFetch('/pi-native-api/sessions')).json();assert.equal(rows.sessions.find(row=>row.id===id).name,'重新命名');
  assert.equal((await f.w.testPlatformFetch('/pi-native-api/files/etc/passwd?type=read')).status,403);
  assert.equal(f.calls.filter(call=>call.path.includes('passwd')).length,0);assert.deepEqual(f.errors,[]);
});

test('switching away and back preserves the active Run and stops its original identifier',async t=>{
  const f=await mount(t,{hold:true,withChild:true});await send(f,'keep running');
  await until(()=>f.calls.some(call=>call.path==='/api/messages/send'),'running');
  const rows=(await(await f.w.testPlatformFetch('/pi-native-api/sessions')).json()).sessions;
  const child=rows.find(row=>row.platformAgentId==='worker'),parent=rows.find(row=>row.platformAgentId==='main');
  f.w.dispatchEvent(new f.w.CustomEvent('pi-workspace:select',{detail:{id:child.id}}));
  await until(()=>!f.w.document.querySelector('.chat-input-textarea'),'child opened');
  assert.equal(f.calls.filter(call=>call.path==='/api/messages/abort').length,0);
  f.w.dispatchEvent(new f.w.CustomEvent('pi-workspace:select',{detail:{id:parent.id}}));
  await until(()=>[...f.w.document.querySelectorAll('button')].some(b=>b.textContent.trim()==='停止'),'original Run restored').catch(error=>{throw Error(error.message+'\n'+f.errors.join('\n')+'\nDOM: '+f.w.document.body.textContent.slice(0,3000)+'\nCalls: '+f.calls.slice(-12).map(call=>call.path).join(','))});
  [...f.w.document.querySelectorAll('button')].find(b=>b.textContent.trim()==='停止').click();
  await until(()=>f.calls.some(call=>call.path==='/api/messages/abort'),'same Run stopped');
  assert.equal(f.calls.filter(call=>call.path==='/api/messages/send').length,1);
  assert.equal(f.calls.find(call=>call.path==='/api/messages/abort').body.runId,f.calls.find(call=>call.path==='/api/messages/send').body.runId);
  assert.deepEqual(f.errors,[]);
});

test('the original new-session workflow creates a platform session before prompting',async t=>{
  const f=await mount(t);
  const button=[...f.w.document.querySelectorAll('button')].find(b=>b.classList.contains('sidebar-new-button'));
  assert.ok(button,'native new-session button');button.click();await sleep(80);await send(f,'new conversation');
  await until(()=>f.calls.some(call=>call.path==='/api/messages/send'),'new session prompt');
  const created=f.calls.findIndex(call=>call.path==='/api/sessions'&&call.init.method==='POST'),sent=f.calls.findIndex(call=>call.path==='/api/messages/send');
  assert.ok(created>=0&&created<sent);assert.equal(f.calls[sent].body.sessionId,'session-new');assert.deepEqual(f.errors,[]);
});

test('a newly created peer conversation keeps a URL that opens its history in a fresh tab', async t => {
  const first = await mount(t, { standardPeer: true });
  const select = first.w.document.querySelector('[aria-label="選擇代理人"]');
  select.value = 'peer'; select.dispatchEvent(new first.w.Event('change', { bubbles: true }));
  await until(() => first.w.document.querySelector('.new-session-brand-name'), 'new peer workspace');
  const historyLength = first.w.history.length;
  await send(first, 'First peer turn');
  await until(() => first.w.document.body.textContent.includes('Peer answer'), 'peer reply');
  first.w.finishPeer();
  await until(() => first.w.localStorage.getItem('pi-chat:run:alice:cGVlcg.session-new') === null, 'peer run settled');
  await type(first, 'Unsent draft');
  const address = new URL(first.w.location.href);
  assert.equal(address.searchParams.get('agent'), 'peer');
  assert.equal(address.searchParams.get('session'), 'cGVlcg.session-new');
  assert.equal(address.searchParams.has('cwd'), false);
  assert.equal(first.w.history.length, historyLength, 'promotion replaces the composer entry');

  const fresh = await mount(t, { standardPeer: true, entry: address.pathname + address.search,
    savedSessions: first.sessions, savedHistory: first.history });
  assert.equal(fresh.w.document.querySelector('[aria-label="選擇代理人"]').value, 'peer');
  assert.ok(fresh.w.document.body.textContent.includes('Peer answer'));
  assert.ok(fresh.calls.some(call => call.path === '/api/sessions/session-new/messages'));
  assert.ok(!fresh.calls.some(call => call.path === '/api/messages/send' || call.path === '/api/sessions' && call.init.method === 'POST'));
  assert.deepEqual(fresh.errors, []);
});

test('new-session drafts in memory and stored drafts are isolated by signed-in user',async t=>{
  const f=await mount(t),key='new:initial:/workspace',{getDraft,setDraft}=f.w.testDrafts;
  setDraft(key,{value:'Alice private draft',images:[]});setDraft('saved-draft',{value:'Alice stored draft',images:[]});
  f.w.testScope('bob');assert.equal(getDraft(key),null);assert.equal(getDraft('saved-draft'),null);
  setDraft(key,{value:'Bob private draft',images:[]});
  f.w.testScope('alice');assert.equal(getDraft(key).value,'Alice private draft');assert.equal(getDraft('saved-draft').value,'Alice stored draft');
});

test('policy failures before dispatch do not leave a phantom Run journal',async t=>{
  const f=await mount(t,{failPolicy:true});
  const response=await f.w.testPlatformFetch('/pi-native-api/agent/bWFpbg.session-1',{method:'POST',body:JSON.stringify({type:'prompt',message:'test'})});
  assert.equal(response.status,503);assert.equal(f.calls.filter(call=>call.path==='/api/messages/send').length,0);
  assert.equal([...Array(f.w.localStorage.length)].map((_,i)=>f.w.localStorage.key(i)).filter(key=>key.startsWith('pi-chat:run:')).length,0);
});

test('own file mentions and session references use existing fileRefs and owned history',async t=>{
  const f=await mount(t);await send(f,'read @/workspace/plot.png and [previous](#session:bWFpbg.session-1)');
  await until(()=>f.calls.some(call=>call.path==='/api/messages/send'),'references dispatched');
  const body=f.calls.find(call=>call.path==='/api/messages/send').body;
  assert.equal(body.fileRefs[0].relativePath,'plot.png');assert.match(body.message,/<session-reference /);assert.match(body.message,/歷史問題/);assert.deepEqual(f.errors,[]);
});

async function openSessionMenu(f){
  await until(()=>f.w.document.querySelector('.session-tree-more-action'),'session actions');
  f.w.document.querySelector('.session-tree-more-action').click();
  await until(()=>f.w.document.querySelector('.sidebar-menu,.sidebar-sheet'),'session menu');
  return f.w.document.querySelector('.sidebar-menu,.sidebar-sheet');
}
async function requestSessionDelete(f){
  const menu=await openSessionMenu(f);
  const item=[...menu.querySelectorAll('[role="menuitem"]')].find(button=>button.textContent.includes('刪除'));
  assert.ok(item,'delete menu item');item.click();
  await until(()=>[...f.w.document.querySelectorAll('[data-row-key] button')].some(button=>button.textContent==='刪除'),'delete confirmation');
}
function confirmSessionDelete(f){
  [...f.w.document.querySelectorAll('[data-row-key] button')].find(button=>button.textContent==='刪除').click();
}

test('session overflow menus keep their scoped positioning when portaled outside the workspace',async t=>{
  const f=await mount(t),menu=await openSessionMenu(f);
  assert.ok(menu.closest('.pi-chat'));
  assert.equal(f.w.document.querySelector('.pi-workspace-root').contains(menu),false);
  assert.equal(f.w.getComputedStyle(menu).position,'fixed');
  assert.equal(f.w.getComputedStyle(menu.querySelector('[role="menuitem"]')).display,'flex');
  assert.ok(Number.parseFloat(menu.style.left)>=8);assert.ok(Number.parseFloat(menu.style.top)>=8);
  assert.equal(f.calls.filter(call=>call.init.method==='DELETE').length,0);
  f.w.document.dispatchEvent(new f.w.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  await until(()=>!f.w.document.querySelector('.sidebar-menu'),'menu dismissed');assert.deepEqual(f.errors,[]);
});

test('session deletion from the overflow menu requires confirmation and calls the owned platform route',async t=>{
  const f=await mount(t,{withChild:true});await requestSessionDelete(f);
  assert.equal(f.calls.filter(call=>call.init.method==='DELETE').length,0);confirmSessionDelete(f);
  await until(()=>f.calls.some(call=>call.path==='/api/sessions/session-1'&&call.init.method==='DELETE'),'platform deletion');
  await until(()=>!f.w.document.querySelector('.session-tree-more-action'),'deleted row removed');
  const request=f.calls.find(call=>call.init.method==='DELETE');assert.equal(request.init.headers.Authorization,'Bearer test-user-token');
  const after = new URLSearchParams(f.w.location.search);assert.equal(after.get('agent'),'main');assert.equal(after.get('cwd'),'/workspace');assert.equal(after.has('session'),false);
  assert.equal(f.calls.filter(call=>call.path.includes('/files')&&call.init.method==='DELETE').length,0);
  assert.deepEqual(f.errors,[]);
});

test('failed session deletion keeps the conversation and its draft and shows the server error',async t=>{
  const f=await mount(t,{deleteFailure:true});await type(f,'unsent draft');await requestSessionDelete(f);confirmSessionDelete(f);
  await until(()=>f.w.document.body.textContent.includes('Unable to persist Session deletion state'),'deletion error');
  assert.ok(f.w.document.body.textContent.includes('歷史問題'));assert.ok(f.w.document.querySelector('.session-tree-more-action'));
  assert.equal(f.w.document.querySelector('.chat-input-textarea').value,'unsent draft');assert.deepEqual(f.errors,[]);
});

test('accepted session deletion reports pending remote cleanup without deleting user files',async t=>{
  const f=await mount(t,{deletePending:true});await requestSessionDelete(f);confirmSessionDelete(f);
  await until(()=>f.w.document.body.textContent.includes('部分資料仍待清理確認'),'pending cleanup notice');
  await until(()=>!f.w.document.querySelector('.session-tree-more-action'),'accepted row removed');
  assert.equal(f.calls.filter(call=>call.path.includes('/files')&&call.init.method==='DELETE').length,0);assert.deepEqual(f.errors,[]);
});

test('mobile session action sheets retain scoped fixed positioning and can cancel deletion',async t=>{
  const f=await mount(t,{mobile:true});await requestSessionDelete(f);
  assert.equal(f.calls.filter(call=>call.init.method==='DELETE').length,0);
  const cancel=[...f.w.document.querySelectorAll('[data-row-key] button')].find(button=>button.textContent==='取消');assert.ok(cancel);cancel.click();
  const menu=await openSessionMenu(f);assert.ok(menu.classList.contains('sidebar-sheet'));assert.ok(menu.closest('.pi-chat'));
  assert.equal(f.w.getComputedStyle(menu.closest('.sidebar-sheet-layer')).position,'fixed');assert.deepEqual(f.errors,[]);
});

test('accepted deletion clears parent and delegated drafts, cached views and Run journals',async t=>{
 const f=await mount(t,{withChild:true}),parent='bWFpbg.session-1',child='d29ya2Vy.child-1';
 for(const id of[parent,child]){f.w.testDrafts.setDraft(id,{value:'private draft',images:[]});f.w.testViews.setSessionViewSnapshot({sessionId:id,revision:'fixture',messages:[],entryIds:[],loadedEntryIds:[]});f.w.localStorage.setItem('pi-chat:run:alice:'+id,JSON.stringify({runId:'old-run'}))}
 await requestSessionDelete(f);confirmSessionDelete(f);
 await until(()=>f.calls.some(call=>call.init.method==='DELETE'),'delete accepted');
 await until(()=>f.w.testDrafts.getDraft(child)===null,'child draft cleared');
 for(const id of[parent,child]){assert.equal(f.w.testDrafts.getDraft(id),null);assert.equal(f.w.testViews.getSessionViewSnapshot(id),null);assert.equal(f.w.localStorage.getItem('pi-chat:run:alice:'+id),null)}assert.deepEqual(f.errors,[]);
});
test('catalog refresh removes old deleted drafts without touching another Agent or new-session drafts',async t=>{
 const f=await mount(t,{withChild:true}),stale='bWFpbg.deleted-elsewhere',fresh='new:initial:/workspace',other='d29ya2Vy.child-1';
 f.w.testDrafts.setDraft(other,{value:'other Agent draft',images:[]});
 f.w.testDrafts.setDraft(stale,{value:'deleted private draft',images:[]});f.w.testDrafts.setDraft(fresh,{value:'new draft',images:[]});
 await f.w.testPlatformFetch('/pi-native-api/sessions');assert.equal(f.w.testDrafts.getDraft(stale),null);assert.equal(f.w.testDrafts.getDraft(fresh).value,'new draft');assert.equal(f.w.testDrafts.getDraft(other).value,'other Agent draft');assert.deepEqual(f.errors,[]);
});
