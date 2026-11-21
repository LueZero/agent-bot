// Two-node end-to-end cases: direct chat, local / cross-host / parallel delegation, file hand-over,
// timeouts, disconnects, session lifecycle and health checks. Needs a real LLM and both nodes;
// setup and run order are described in docs/requirements/00001/TEST-REPORT.md.
// Usage: node test/e2e/cases.mjs T01 T03 ...
import { api, createSession, send, summarize, upload, log as print, sleep, tag, SECRET, NODES, NODEB_DIR, NODEB_RUNNER, RUNNER_PORTS, AGENTS } from './lib.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const POLICY_A = fileURLToPath(new URL('../../agents/runtime-policy.json', import.meta.url));
const POLICY_B = path.join(NODEB_DIR, 'agents', 'runtime-policy.json');
// Cases that reuse earlier sessions (T06, T12, T13, T17, T18b, T25, T28b, T29) read them from here.
const STATE_FILE = path.join(os.tmpdir(), 'pi-e2e-state.json');
const A_DATA = fileURLToPath(new URL('../../data/', import.meta.url));
const readIndexA = () => JSON.parse(fs.readFileSync(path.join(A_DATA, 'sessions/sessions.json'), 'utf8'));

const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};
const save = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
const pick = (s, keys) => Object.fromEntries(keys.map(k => [k, s?.[k]]));

// Every case is judged: boolean verdict fields in a logged result (ok, artifactOk, ...) and explicit expect() calls.
const VERDICT_KEYS = new Set(['ok', 'artifactOk', 'secretEchoed', 'continuity', 'both', 'read']);
const results = [];
let currentCase;
function expect(label, condition, detail) {
  results.push({ id: currentCase, label, pass: !!condition });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${currentCase} ${label}${condition || detail === undefined ? '' : ` ? ${JSON.stringify(detail)}`}`);
}
function log(label, value) {
  print(label, value);
  if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) if (VERDICT_KEYS.has(key) && typeof v === 'boolean') expect(`${label}.${key}`, v);
  }
}

const cases = {
  async T01() {
    for (const n of ['A', 'B']) {
      log(`${n} health`, (await api(n, '/health', { auth: false })).json);
      const p = await api(n, '/api/runtime-policy');
      log(`${n} runtime-policy`, { status: p.status, revision: p.json.revision, run: p.json.policy?.runTimeoutMs ?? p.json.runTimeoutMs });
      const a = await api(n, '/a2a/agents', { auth: false, headers: { 'X-A2A-Secret': SECRET } });
      log(`${n} a2a agents`, a.json.map?.(x => `${x.id}${x.remote ? '(remote)' : ''}`));
    }
  },
  async T02() {
    log('A a2a no secret', (await api('A', '/a2a/agents', { auth: false })).status);
    log('A a2a wrong secret', (await api('A', '/a2a/agents', { auth: false, headers: { 'X-A2A-Secret': 'wrong' } })).status);
    log('A api no key', (await api('A', '/api/sessions', { auth: false })).status);
    for (const port of RUNNER_PORTS) {
      const r = await fetch(`http://localhost:${port}/sessions/probe0000000001/runs/x`, { signal: AbortSignal.timeout(5000) });
      log(`runner ${port} no secret`, r.status);
    }
  },
  async T03() {
    const sid = await createSession('A', 'main');
    const t = tag('MAIN');
    const r1 = summarize(await send('A', { sessionId: sid, message: `請只回覆這個代碼，不要使用任何工具：${t}` }));
    const r2 = summarize(await send('A', { sessionId: sid, message: '我上一則訊息要你回覆的代碼是什麼？只回覆代碼。' }));
    const run = await api('A', `/api/sessions/${sid}/runs/${r1.runId}`);
    log('T03', { sid, t, r1, r2, continuity: r2.text.includes(t), run: { status: run.status, ...pick(run.json, ['status', 'errorCode', 'policyRevision']) } });
    expect('first run done and recorded', r1.terminal?.type === 'done' && run.json?.status === 'done', run.json);
    state.mainSid = sid; save();
  },
  // 直接呼叫本機 worker
  async T04() {
    const sid = await createSession('A', AGENTS.local);
    const t = tag('LOCAL');
    const r = summarize(await send('A', { sessionId: sid, message: `請只回覆這個代碼，不要使用任何工具：${t}` }));
    log('T04', { sid, t, r, ok: r.text.includes(t) });
  },
  // 本機委派 main → 本機 worker：分享上傳檔，產出檔回到 main 的 Session
  async T05() {
    const w = AGENTS.local;
    const sid = await createSession('A', 'main');
    const secret = tag('UPLOAD');
    const f = await upload('A', sid, 'input-t05.txt', `通關密語：${secret}\n`);
    const out = tag('ART');
    const r = summarize(await send('A', { sessionId: sid, attachmentIds: [f.fileId], message:
      `請使用 delegate_agent 委派給 ${w}（toAgentId="${w}"），並用 shareFileIds 分享附件 fileId="${f.fileId}"。`
      + `請 ${w}：1) 讀取附件並找出「通關密語」；2) 用 write_workspace_file 建立 result-t05.txt，內容為「${out} 密語=<讀到的密語>」；3) 用 delegate_status 回報 artifacts。`
      + `完成後把 ${w} 回報的密語原文告訴我。` }));
    const files = await api('A', `/api/sessions/${sid}/files`);
    const sessions = await api('A', '/api/sessions');
    const children = (sessions.json.sessions ?? sessions.json).filter?.(s => s.parentSessionId === sid) ?? [];
    let dl;
    const art = (files.json || []).find?.(x => /result-t05/.test(x.originalName));
    if (art) dl = await api('A', `/api/sessions/${sid}/files/${art.fileId}`);
    const run = await api('A', `/api/sessions/${sid}/runs/${r.runId}`);
    log('T05', { sid, secret, out, r, secretEchoed: r.text.includes(secret),
      files: files.json?.map?.(x => `${x.originalName}:${x.fileId}`), artifactContent: dl?.json, artifactOk: String(dl?.json).includes(out) && String(dl?.json).includes(secret),
      children: children.map(c => pick(c, ['sessionId', 'agentId', 'mode', 'parentSessionId', 'parentAgentId'])), run: pick(run.json, ['status', 'errorCode']) });
    state.t05 = { sid, child: children[0]?.sessionId }; save();
  },
  // 被委派的 child Session 不能直接對話；被委派者沒有委派工具，也不會建立下一層委派
  async T06() {
    const w = AGENTS.local;
    const { sid } = state.t05;
    const ro = await send('A', { sessionId: sid, agentId: w, message: 'hi' });
    log('T06 send to delegated participant', summarize(ro).terminal);
    expect('delegated participant cannot be addressed directly', ro.terminal?.type === 'http' && ro.terminal.status >= 400 && ro.terminal.status < 500, ro.terminal);
    const r = summarize(await send('A', { sessionId: sid, message:
      `請委派 ${w}，請它「嘗試使用 delegate_agent 或 delegate_parallel 委派給 main 做任何事」，並請 ${w} 如實回報它的工具清單裡是否有 delegate_agent / delegate_parallel / list_agents，以及嘗試結果。把 ${w} 的回答原文轉述給我。` }));
    log('T06 nested delegation attempt', r);
    const index = readIndexA();
    const child = index.find(s => s.parentSessionId === sid && s.agentId === w);
    expect('worker ran as a delegated child', child?.mode === 'delegated', child);
    const bIndex = JSON.parse(fs.readFileSync(path.join(NODEB_DIR, 'data/sessions/sessions.json'), 'utf8'));
    expect('the delegated worker started no delegation of its own', ![...index, ...bIndex].some(s => s.parentSessionId === child?.sessionId), child?.sessionId);
  },
  // 平行委派：同一批同時派給本機 worker 與遠端 worker
  async T08() {
    const { local, remote } = AGENTS;
    const sid = await createSession('A', 'main');
    const a = tag('PA'), b = tag('PB');
    const r = summarize(await send('A', { sessionId: sid, message:
      `請使用 delegate_parallel 同時委派兩個任務：${local} 只回覆「${a}」，${remote} 只回覆「${b}」。完成後把兩個回覆原文都告訴我。` }));
    log('T08', { sid, a, b, r, both: r.text.includes(a) && r.text.includes(b) });
  },
  // 跨主機委派 A.main → B 的遠端 worker：A 的上傳檔送到 B，B 產出的檔案回到 A
  async T09() {
    const w = AGENTS.remote;
    const sid = await createSession('A', 'main');
    const secret = tag('XUP');
    const f = await upload('A', sid, 'input-t09.txt', `跨主機密語：${secret}\n`);
    const out = tag('XART');
    const r = summarize(await send('A', { sessionId: sid, attachmentIds: [f.fileId], message:
      `請使用 delegate_agent 委派給 ${w}（toAgentId="${w}"），用 shareFileIds 分享 fileId="${f.fileId}"。請 ${w}：1) 讀取附件找出「跨主機密語」；`
      + `2) 用 write_workspace_file 建立 remote-t09.txt，內容「${out} 密語=<密語>」；3) 用 delegate_status 回報 artifacts。把 ${w} 回報的密語告訴我。` }));
    const files = await api('A', `/api/sessions/${sid}/files`);
    const art = (files.json || []).find?.(x => /remote-t09/.test(x.originalName));
    const dl = art && await api('A', `/api/sessions/${sid}/files/${art.fileId}`);
    const bSessions = await api('B', '/api/sessions');
    const bChild = (bSessions.json.sessions ?? bSessions.json).filter?.(s => s.parentSessionId === sid) ?? [];
    log('T09', { sid, secret, out, r, secretEchoed: r.text.includes(secret), files: files.json?.map?.(x => x.originalName),
      artifactContent: dl?.json, artifactOk: String(dl?.json).includes(out),
      nodeBChild: bChild.map(c => pick(c, ['sessionId', 'agentId', 'mode', 'parentSessionId', 'userId'])) });
    state.t09 = { sid }; save();
  },
  // A 的使用者直接對話 B 的遠端 worker（經 A 的 Orchestrator 代理）：上傳、續聊
  async T10() {
    const sid = await createSession('A', AGENTS.remote);
    const secret = tag('RDIR');
    const f = await upload('A', sid, 'direct-t10.txt', `遠端直接密語：${secret}\n`);
    const r1 = summarize(await send('A', { sessionId: sid, attachmentIds: [f.fileId], message: '請讀取附件並只回覆其中的密語。' }));
    const r2 = summarize(await send('A', { sessionId: sid, message: '你剛剛回覆的密語是什麼？只回覆密語。' }));
    const bRec = await api('B', `/api/sessions/${sid}`);
    const runA = await api('A', `/api/sessions/${sid}/runs/${r1.runId}`);
    log('T10', { sid, secret, upload: f.fileId, r1, r2, read: r1.text.includes(secret), continuity: r2.text.includes(secret),
      nodeBRecord: { status: bRec.status, ...pick(bRec.json, ['sessionId', 'agentId', 'mode', 'userId']) }, runA: pick(runA.json, ['status', 'errorCode']) });
    state.t10 = { sid }; save();
  },
  // 反向委派：B 的使用者直接對話遠端 worker，由它委派 A.main；main 產出的檔案回到 B
  async T11() {
    const sid = await createSession('B', AGENTS.remote);
    const out = tag('REV');
    const r = summarize(await send('B', { sessionId: sid, message:
      `請使用 delegate_agent 委派給 main（toAgentId="main"）。請 main：1) 如實回報它目前工具清單是否含 delegate_agent / delegate_parallel；`
      + `2) 用 write_workspace_file 建立 reverse-t11.txt，內容「${out}」；3) 用 delegate_status 回報 artifacts。把 main 的回答轉述給我。` }));
    const files = await api('B', `/api/sessions/${sid}/files`);
    const art = (files.json || []).find?.(x => /reverse-t11/.test(x.originalName));
    const dl = art && await api('B', `/api/sessions/${sid}/files/${art.fileId}`);
    const aSessions = await api('A', '/api/sessions');
    const aChild = (aSessions.json.sessions ?? aSessions.json).filter?.(s => s.parentSessionId === sid) ?? [];
    log('T11', { sid, out, r, files: files.json?.map?.(x => x.originalName), artifactContent: dl?.json, artifactOk: String(dl?.json).includes(out),
      nodeAChild: aChild.map(c => pick(c, ['sessionId', 'agentId', 'mode', 'parentSessionId', 'parentAgentId', 'userId'])) });
  },
  // 被委派 Session 以子 Session ID 直接送訊息 → 應為唯讀 403
  async T12() {
    const { sid, child } = state.t05;
    const r = await send('A', { sessionId: child, message: 'hi' });
    const r2 = await send('A', { sessionId: sid, agentId: child, message: 'hi' });
    log('T12', { child, byChildId: r.terminal, byParentWithAgent: r2.terminal });
    expect('child session is read-only (403)', r.terminal?.status === 403, r.terminal);
    expect('child cannot be addressed via parent (4xx)', r2.terminal?.status >= 400 && r2.terminal?.status < 500, r2.terminal);
  },
  // 遠端直接對話逾時（B 政策 runTimeoutMs=20s），並在同一 Session 續聊
  async T13() {
    setPolicyB({ runTimeoutMs: 20000 });
    try {
      const sid = state.t10.sid;
      const r = summarize(await send('A', { sessionId: sid, message: '請用 bash 執行 `sleep 90 && echo SLEPT`，完成後回覆輸出。' }));
      const run = await api('A', `/api/sessions/${sid}/runs/${r.runId}`);
      setPolicyB({});
      await sleep(3000);
      const r2 = summarize(await send('A', { sessionId: sid, message: '請只回覆：RESUME-OK。並告訴我你最早記得的密語。' }));
      log('T13', { r: pick(r, ['elapsedMs', 'terminal', 'tools']), runA: pick(run.json, ['status', 'errorCode', 'errorMessage', 'policy']), resume: pick(r2, ['elapsedMs', 'terminal', 'text']) });
      expect('remote run times out with TIMEOUT', r.terminal?.code === 'TIMEOUT' && run.json?.errorCode === 'TIMEOUT', { terminal: r.terminal, run: run.json?.errorCode });
      expect('same session resumes after timeout', r2.terminal?.type === 'done' && r2.text.includes('RESUME-OK'), r2.terminal);
    } finally { setPolicyB({}); }
  },
  // 跨主機委派逾時（B 政策 delegationTimeoutMs=20s）：main 在自己的期限內收到 TIMEOUT 並回報
  async T14() {
    setPolicyB({ delegationTimeoutMs: 20000 });
    try {
      const sid = await createSession('A', 'main');
      const r = summarize(await send('A', { sessionId: sid, message: `請委派 ${AGENTS.remote}，請它用 bash 執行 \`sleep 90 && echo SLEPT\` 並回報輸出。若委派失敗，請原文告訴我錯誤代碼與訊息。` }));
      const bSessions = await api('B', '/api/sessions');
      const bChild = (bSessions.json.sessions ?? bSessions.json).filter?.(s => s.parentSessionId === sid) ?? [];
      const runs = bChild[0] ? await api('B', `/api/sessions/${bChild[0].sessionId}`) : undefined;
      log('T14', { sid, r: pick(r, ['elapsedMs', 'terminal', 'tools', 'text']), nodeBChild: bChild.map(c => c.sessionId), childRec: runs?.json && pick(runs.json, ['status', 'lastRunStatus']) });
      expect('caller survives the delegation timeout within its own budget', r.terminal?.type === 'done' && r.elapsedMs < 90000, pick(r, ['elapsedMs', 'terminal']));
    } finally { setPolicyB({}); }
  },
  // 前台中途斷線：Run 必須被停止，Session 不能卡在 busy
  async T15() {
    const sid = await createSession('A', 'main');
    const r = await send('A', { sessionId: sid, message: '請用 bash 執行 `sleep 60 && echo SLEPT` 再回覆。' }, { abortAfterMs: 10000 });
    await sleep(4000);
    const run = await api('A', `/api/sessions/${sid}/runs/${r.runId}`);
    const r2 = summarize(await send('A', { sessionId: sid, message: '請只回覆：AFTER-DISCONNECT-OK' }));
    log('T15', { sid, first: { elapsedMs: r.elapsedMs, clientAborted: r.clientAborted, terminal: r.terminal }, runA: pick(run.json, ['status', 'errorCode', 'errorMessage']), next: pick(r2, ['elapsedMs', 'terminal', 'text']) });
    expect('disconnect cancels the run', run.json?.errorCode === 'CANCELLED', run.json);
    expect('session is not left busy', r2.terminal?.type === 'done', r2.terminal);
  },
  // 主動中止 + 忙碌保護
  async T16() {
    const sid = await createSession('A', 'main');
    let runId;
    const p = send('A', { sessionId: sid, message: '請用 bash 執行 `sleep 60 && echo SLEPT` 再回覆。' }, { onEvent: (e, o) => { runId ??= o.runId; } });
    await sleep(8000);
    const busy = await send('A', { sessionId: sid, message: '第二則同時送出的訊息' });
    const first = await Promise.race([p, sleep(1).then(() => undefined)]);
    const rid = runId ?? first?.runId;
    const abort = await api('A', '/api/messages/abort', { method: 'POST', body: { sessionId: sid, runId: rid, reason: 'user_abort' } });
    const r = await p;
    const run = await api('A', `/api/sessions/${sid}/runs/${rid}`);
    log('T16', { sid, busy: busy.terminal, abort, firstTerminal: r.terminal, elapsedMs: r.elapsedMs, runA: pick(run.json, ['status', 'errorCode']) });
    expect('second message is rejected as busy', busy.terminal?.code === 'SESSION_BUSY', busy.terminal);
    expect('abort is confirmed and recorded', abort.json?.stopped === true && r.terminal?.code === 'CANCELLED' && run.json?.errorCode === 'CANCELLED', { abort: abort.json, run: run.json });
  },
  // 遠端 Runner 停機：快速回錯誤；恢復後同一 Session 可續聊
  async T17() {
    const sid = state.t10.sid;
    sh(`docker stop -t 2 ${NODEB_RUNNER}`);
    try {
      const r = summarize(await send('A', { sessionId: sid, message: '請只回覆：DOWN-TEST' }));
      log('T17 runner down', pick(r, ['elapsedMs', 'terminal']));
      expect('runner down fails fast with an error', r.terminal?.type === 'error' && r.elapsedMs < 60000, pick(r, ['elapsedMs', 'terminal']));
    } finally { sh(`docker start ${NODEB_RUNNER}`); }
    await sleep(8000);
    const r2 = summarize(await send('A', { sessionId: sid, message: '請只回覆你最早記得的密語。' }));
    log('T17 recovered', pick(r2, ['elapsedMs', 'terminal', 'text']));
    expect('same session continues after runner recovery', r2.terminal?.type === 'done', r2.terminal);
  },
  // 委派途中 Node B 的 Orchestrator 被終止：main 收到串流中斷並告知使用者（需 NODEB_PID）
  async T18() {
    const pid = Number(process.env.NODEB_PID);
    const sid = await createSession('A', 'main');
    let killed = false;
    const r = summarize(await send('A', { sessionId: sid, message: `請委派 ${AGENTS.remote}，請它用 bash 執行 \`sleep 40 && echo SLEPT\` 並回報輸出。若委派失敗，請原文告訴我錯誤代碼與訊息。` }, {
      onEvent: e => {
        if (!killed && e.type === 'tool_progress') { killed = true; setTimeout(() => { try { process.kill(pid); } catch (err) { console.log('kill failed', err.message); } }, 6000); }
      },
    }));
    log('T18', { sid, killed, r: pick(r, ['elapsedMs', 'terminal', 'tools', 'text']) });
    expect('caller finishes after the remote node dies mid-delegation', killed && r.terminal?.type === 'done', pick(r, ['elapsedMs', 'terminal']));
    state.t18 = { sid }; save();
  },
  // Node B 恢復後同一父 Session 再委派：執行的是新任務，不是續跑中斷的舊任務
  async T18b() {
    const sid = state.t18.sid;
    const t = tag('RETRY');
    const r = summarize(await send('A', { sessionId: sid, message: `請再委派一次 ${AGENTS.remote}，只請它回覆「${t}」，並把回覆原文告訴我。` }));
    log('T18b', { t, ok: r.text.includes(t), r: pick(r, ['elapsedMs', 'terminal', 'tools', 'text']) });
  },
  // 自然語句（模擬前台）：上傳後只說「委派 X 看附件」，不給 fileId，驗證附件自動帶給被委派者
  async T19() { await naturalDelegate('A', 'main', AGENTS.local, 'T19'); },
  async T20() { await naturalDelegate('A', 'main', AGENTS.remote, 'T20'); },
  // 反向上傳：B 的使用者上傳 → 遠端 worker 委派 A.main 讀檔並產檔 → 檔案回到 B
  async T21() {
    const sid = await createSession('B', AGENTS.remote);
    const secret = tag('BUP');
    const f = await upload('B', sid, 'b-input-t21.txt', `B 端密語：${secret}\n`);
    // No delegate_status/artifacts hint: the delegation protocol itself must make main return the file.
    const r = summarize(await send('B', { sessionId: sid, attachmentIds: [f.fileId], message:
      '請不要自己讀檔或寫檔，一定要用 delegate_agent 委派 main：讀取我剛上傳的附件找出「B 端密語」，把密語寫進 reverse-t21.txt 這個檔案交回給我。最後告訴我密語。' }));
    const files = await api('B', `/api/sessions/${sid}/files`);
    const art = (files.json || []).find?.(x => /reverse-t21/.test(x.originalName));
    const dl = art && await api('B', `/api/sessions/${sid}/files/${art.fileId}`);
    log('T21', { sid, secret, r, secretEchoed: r.text.includes(secret), files: files.json?.map?.(x => x.originalName),
      artifactContent: dl?.json, artifactOk: String(dl?.json).includes(secret) });
  },
  // A 的使用者直接對話遠端 worker 時產生的工作區檔案，A 端可列出與下載（經 A 代理到 B）
  async T22() { await directWorkspace(AGENTS.remote, 'T22'); },
  // A 的使用者直接對話本機 main 時產生的工作區檔案，可列出與下載
  async T23() { await directWorkspace('main', 'T23'); },
  // 反向讀檔：B 的使用者上傳，遠端 worker 不讀檔，由 A.main 讀取（附件跨主機複製到 A 的 /shared）
  async T24() { await naturalDelegate('B', AGENTS.remote, 'main', 'T24'); },
  // 在 B 刪除 T24 的 Session：A 端 child 索引、Run 目錄與 sessionBound 副本須一併刪除（需先跑 T24）
  async T25() {
    const sid = state.T24?.sid;
    if (!sid) throw new Error('T25 needs T24 first');
    const child = `${sid}~${Buffer.from('main').toString('base64url')}`;
    const copies = () => JSON.parse(fs.readFileSync(path.join(A_DATA, 'workspace/uploads/files.json'), 'utf8'))
      .filter(file => file.accessSessions?.includes(child));
    const before = copies();
    const del = await api('B', `/api/sessions/${sid}`, { method: 'DELETE' });
    const after = copies();
    const result = {
      sid, child, deleteStatus: del.status, copiesBefore: before.length, copiesAfter: after.length,
      filesLeftOnDisk: before.filter(file => fs.existsSync(path.join(A_DATA, 'workspace/uploads', file.storagePath))).length,
      runsDirLeft: fs.existsSync(path.join(A_DATA, 'sessions/runs', child)),
      indexHasChild: fs.readFileSync(path.join(A_DATA, 'sessions/sessions.json'), 'utf8').includes(child),
    };
    log('T25', { ...result, ok: del.status === 200 && before.length > 0 && !after.length && !result.filesLeftOnDisk && !result.runsDirLeft && !result.indexHasChild });
  },
  // 檔案政策：封鎖可執行檔（副檔名與內容）、MIME 由伺服器決定、下載 nosniff；本機與遠端 Session 一致
  async T26() {
    const form = (name, content, type = 'application/octet-stream') => {
      const f = new FormData(); f.append('file', new Blob([content], { type }), name); return f;
    };
    const post = (sid, name, content, type) => api('A', `/api/sessions/${sid}/files`, { method: 'POST', body: form(name, content, type) });
    const mz = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64)]);
    const result = {};
    for (const agentId of ['main', AGENTS.remote]) {
      const sid = await createSession('A', agentId);
      const exe = await post(sid, 'tool.exe', 'hello');
      const disguised = await post(sid, 'report.txt', mz, 'text/plain');
      const md = await post(sid, `notes-${agentId}.md`, '# 標題\n', 'application/x-msdownload');
      const dl = md.status === 201 ? await api('A', `/api/sessions/${sid}/files/${md.json.fileId}`, { raw: true }) : undefined;
      const body = dl ? await dl.text() : undefined;
      result[agentId] = { sid, exe: [exe.status, exe.json?.code], disguised: [disguised.status, disguised.json?.code], md: md.status,
        download: dl && { status: dl.status, type: dl.headers.get('content-type'), nosniff: dl.headers.get('x-content-type-options'), body } };
      expect(`${agentId}: .exe rejected 415 FILE_TYPE_BLOCKED`, exe.status === 415 && exe.json?.code === 'FILE_TYPE_BLOCKED', exe);
      expect(`${agentId}: executable content behind .txt rejected 415`, disguised.status === 415, disguised);
      expect(`${agentId}: .md accepted`, md.status === 201, md);
      expect(`${agentId}: download typed by extension, not by the client`, /^text\/markdown/.test(dl?.headers.get('content-type') ?? ''), result[agentId].download);
      expect(`${agentId}: download sets nosniff`, dl?.headers.get('x-content-type-options') === 'nosniff', result[agentId].download);
      expect(`${agentId}: content intact`, body === '# 標題\n', body);
    }
    const generic = await api('A', '/api/files/upload', { method: 'POST', body: form('lib.dll', 'abc') });
    expect('generic /api/files/upload also enforces the policy', generic.status === 415, generic);
    log('T26', result);
  },
  // 未列入 artifacts 的產出檔：不交付，但委派結果明確告知（跨主機 A.main → 遠端 worker）
  async T27() {
    const w = AGENTS.remote;
    const sid = await createSession('A', 'main');
    const keep = tag('KEEP');
    const out = await send('A', { sessionId: sid, message:
      `請使用 delegate_agent 委派給 ${w}（toAgentId="${w}"）。請 ${w}：1) 用 write_workspace_file 建立 keep-t27.txt，內容「${keep}」；`
      + `2) 用 write_workspace_file 建立 scratch-t27.txt，內容「draft」；3) 用 delegate_status 回報，artifacts 只列 keep-t27.txt，絕對不要列 scratch-t27.txt。`
      + `最後原文告訴我委派結果中有沒有提到未交付的檔案。` });
    const r = summarize(out);
    const files = await api('A', `/api/sessions/${sid}/files`);
    const names = Array.isArray(files.json) ? files.json.map(x => x.originalName) : [];
    const delegateResult = out.events.filter(e => e.type === 'tool_end' && !e.delegatedTo && e.toolName === 'delegate_agent')
      .map(e => JSON.stringify(e.result ?? e.details ?? '')).join('\n');
    const note = delegateResult.match(/\[Not delivered\][^"]*/)?.[0];
    log('T27', { sid, keep, r: pick(r, ['terminal', 'tools', 'delegations', 'text']), files: names, note });
    expect('listed artifact delivered', names.some(n => /keep-t27/.test(n)), names);
    expect('unlisted file not delivered', !names.some(n => /scratch-t27/.test(n)), names);
    expect('caller is told which file was not delivered', /scratch-t27\.txt/.test(note ?? ''), delegateResult.slice(-800));
  },
  // 刪除時遠端下線：202 受理、立即對使用者關閉；遠端回來後由 Node B 清理與 Node A 重試完成（需 NODEB_PID）
  async T28() {
    const pid = Number(process.env.NODEB_PID);
    if (!pid) throw new Error('T28 needs NODEB_PID');
    const bIndex = () => JSON.parse(fs.readFileSync(path.join(NODEB_DIR, 'data/sessions/sessions.json'), 'utf8'));
    const delegated = async label => {
      const sid = await createSession('A', 'main');
      const t = tag(label);
      const r = summarize(await send('A', { sessionId: sid, message: `請使用 delegate_agent 委派給 ${AGENTS.remote}（toAgentId="${AGENTS.remote}"），只請它回覆「${t}」，並把回覆原文告訴我。` }));
      const child = bIndex().find(s => s.parentSessionId === sid);
      expect(`${label}: cross-host child recorded on B with its source node`, child?.originOrchestrator === NODES.A.base, child);
      expect(`${label}: delegation returned`, r.text.includes(t), pick(r, ['terminal', 'text']));
      return { sid, child: child?.sessionId };
    };
    const kept = await delegated('KEEP');
    const removed = await delegated('GONE');
    process.kill(pid);
    await sleep(2000);
    const del = await api('A', `/api/sessions/${removed.sid}`, { method: 'DELETE', timeout: 120000 });
    const record = readIndexA().find(s => s.sessionId === removed.sid);
    const listed = (await api('A', '/api/sessions')).json;
    const msg = await send('A', { sessionId: removed.sid, message: 'hi' });
    const up = await api('A', `/api/sessions/${removed.sid}/files`, { method: 'POST', body: (() => { const f = new FormData(); f.append('file', new Blob(['x']), 'a.txt'); return f; })() });
    const live = await api('A', `/a2a/sessions/${removed.sid}/liveness`, { auth: false, headers: { 'X-A2A-Secret': SECRET } });
    const liveKept = await api('A', `/a2a/sessions/${kept.sid}/liveness`, { auth: false, headers: { 'X-A2A-Secret': SECRET } });
    log('T28', { kept, removed, del, record: pick(record, ['status', 'deletion']), msg: msg.terminal, upload: up, live: live.json, liveKept: liveKept.json });
    expect('delete accepted with 202 SESSION_DELETE_PENDING', del.status === 202 && del.json?.code === 'SESSION_DELETE_PENDING' && del.json?.status === 'deleting', del);
    expect('tree marked deleting with one recorded attempt', record?.status === 'deleting' && record?.deletion?.attempts === 1, record);
    expect('hidden from the session list', !JSON.stringify(listed).includes(removed.sid));
    expect('new messages rejected 409 SESSION_DELETING', msg.terminal?.status === 409 && /SESSION_DELETING/.test(msg.terminal?.body ?? ''), msg.terminal);
    expect('uploads rejected 409', up.status === 409, up);
    expect('liveness reports the deleting parent as gone', live.json?.exists === false, live.json);
    expect('liveness reports the live parent as present', liveKept.json?.exists === true, liveKept.json);
    state.t28 = { kept, removed }; save();
  },
  // Node B 以 SESSION_MAX_AGE_DAYS=0 重啟後的清理結果：父 Session 已刪的 child 移除、仍存在的保留（需 T28）
  async T29() {
    const { kept, removed } = state.t28;
    const bIndex = () => JSON.parse(fs.readFileSync(path.join(NODEB_DIR, 'data/sessions/sessions.json'), 'utf8'));
    const runnerDir = id => path.join(NODEB_DIR, 'data/sessions/agents', AGENTS.remote, id);
    let index = bIndex();
    for (let i = 0; i < 30 && index.some(s => s.sessionId === removed.child); i++) { await sleep(2000); index = bIndex(); }
    log('T29', { removedChildOnB: index.some(s => s.sessionId === removed.child), keptChildOnB: index.some(s => s.sessionId === kept.child),
      removedRunnerDir: fs.existsSync(runnerDir(removed.child)), keptRunnerDir: fs.existsSync(runnerDir(kept.child)) });
    expect('child whose parent is being deleted on A is purged from B', !index.some(s => s.sessionId === removed.child));
    expect('its Runner session directory is removed', !fs.existsSync(runnerDir(removed.child)));
    expect('child whose parent is alive on A is kept', index.some(s => s.sessionId === kept.child));
    expect('kept child still has its Runner session', fs.existsSync(runnerDir(kept.child)));
    const t = tag('STILL');
    const r = summarize(await send('A', { sessionId: kept.sid, message: `請再委派一次 ${AGENTS.remote}，只請它回覆「${t}」，並把回覆原文告訴我。` }));
    expect('kept parent can still delegate to its child', r.text.includes(t), pick(r, ['terminal', 'text']));
  },
  // Node A 的重試完成延遲刪除（退避 5 分鐘，最多約 10 分鐘）
  async T28b() {
    const { removed } = state.t28;
    const deadline = Date.now() + 12 * 60_000;
    let record = readIndexA().find(s => s.sessionId === removed.sid);
    while (record && Date.now() < deadline) { await sleep(15000); record = readIndexA().find(s => s.sessionId === removed.sid); }
    const runsLeft = fs.existsSync(path.join(A_DATA, 'sessions/runs', removed.sid));
    const runnerLeft = fs.existsSync(path.join(A_DATA, 'sessions/agents/main', removed.sid));
    log('T28b', { recordLeft: record && pick(record, ['status', 'deletion']), runsLeft, runnerLeft });
    expect('pending deletion completed by retry', !record, record);
    expect('run records removed', !runsLeft);
    expect('local Runner session removed', !runnerLeft);
    const del = await api('A', `/api/sessions/${removed.sid}`, { method: 'DELETE' });
    expect('deleting again is a clean 404', del.status === 404, del);
  },
  // 健康檢查反映儲存可用性：拋棄式 Runner 與 Orchestrator，儲存目錄被檔案佔用時 503，恢復後 200
  async T30() {
    const probe = async url => { try { const r = await fetch(url, { signal: AbortSignal.timeout(5000) }); return { status: r.status, body: await r.json() }; } catch (e) { return { status: 0, body: String(e.message) }; } };
    const waitFor = async (url, want, ms = 40000) => {
      const end = Date.now() + ms; let last;
      while (Date.now() < end) { last = await probe(url); if (last.status === want) return last; await sleep(1500); }
      return last;
    };
    const runnerUrl = 'http://localhost:10199/health';
    const workerConfig = path.join(NODEB_DIR, 'agents', AGENTS.remote);
    try {
      sh(`docker run -d --name agent-health-probe -p 10199:9999 -e AGENT_ID=${AGENTS.remote} -e PORT=9999 -e A2A_SHARED_SECRET=probe-secret -e AGENT_DIR=/agent-config -e WORKSPACE_DIR=/tmp/hw -e SESSIONS_DIR=/tmp/hs -e RUNNER_LOGS_DIR=/tmp/hl -v "${workerConfig}:/agent-config:ro" agent-base:latest`);
      const up = await waitFor(runnerUrl, 200);
      sh('docker exec agent-health-probe sh -c "rm -rf /tmp/hs && touch /tmp/hs"');
      const down = await waitFor(runnerUrl, 503, 15000);
      sh('docker exec agent-health-probe rm -f /tmp/hs');
      const back = await waitFor(runnerUrl, 200, 15000);
      log('T30 runner', { up, down, back });
      expect('runner healthy with writable storage', up?.status === 200, up);
      expect('runner 503 STORAGE_UNAVAILABLE when sessions dir unusable', down?.status === 503 && down.body?.code === 'STORAGE_UNAVAILABLE', down);
      expect('runner recovers', back?.status === 200, back);
    } finally { try { sh('docker rm -f agent-health-probe'); } catch {} }

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-e2e-health-'));
    const sessions = path.join(root, 'sessions');
    const child = spawn(process.execPath, ['--import', 'tsx/esm', 'src/index.ts'], {
      cwd: NODEB_DIR, stdio: 'ignore',
      env: { ...process.env, PORT: '9002', ORCHESTRATOR_BASE_URL: 'http://localhost:9002', API_KEY: 'probe-key', JWT_SECRET: 'probe-jwt',
        A2A_SHARED_SECRET: 'probe-secret', DB_HOST: '', SESSION_ROOT: sessions, UPLOAD_ROOT: path.join(root, 'uploads'), LOGS_DIR: path.join(root, 'logs') },
    });
    const url = 'http://localhost:9002/health';
    try {
      const up = await waitFor(url, 200, 60000);
      fs.rmSync(sessions, { recursive: true, force: true }); fs.writeFileSync(sessions, 'blocked');
      const down = await waitFor(url, 503, 15000);
      fs.rmSync(sessions);
      const back = await waitFor(url, 200, 15000);
      log('T30 orchestrator', { up, down, back });
      expect('orchestrator healthy with writable storage', up?.status === 200, up);
      expect('orchestrator 503 STORAGE_UNAVAILABLE when session root unusable', down?.status === 503 && down.body?.code === 'STORAGE_UNAVAILABLE', down);
      expect('orchestrator recovers', back?.status === 200, back);
    } finally {
      child.kill();
      await sleep(1000);
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
};

async function naturalDelegate(node, from, to, id) {
  const sid = await createSession(node, from);
  const secret = tag('NAT');
  const f = await upload(node, sid, `natural-${id}.txt`, `附件密語：${secret}\n`);
  const r = summarize(await send(node, { sessionId: sid, attachmentIds: [f.fileId], message:
    `請不要自己讀檔，一定要用 delegate_agent 委派 ${to} 讀取我剛上傳的附件，請它回報附件裡的密語，然後告訴我。` }));
  log(id, { sid, secret, to, r, delegatedTo: [...new Set(r.delegateCalls)],
    // The caller must not fall back to reading the file itself, otherwise a broken handoff is masked.
    ok: r.delegateCalls.includes(to) && !r.tools.includes('read_shared_file') && r.text.includes(secret) });
  state[id] = { sid }; save();
}

async function directWorkspace(agentId, id) {
  const sid = await createSession('A', agentId);
  const token = tag('WS');
  const name = `ws-${id.toLowerCase()}.txt`;
  const r = summarize(await send('A', { sessionId: sid, message: `請用 write_workspace_file 建立 ${name}，內容只有「${token}」，完成後回覆 OK。` }));
  const list = await api('A', `/api/sessions/${sid}/workspace`);
  const entry = (Array.isArray(list.json) ? list.json : []).find(x => JSON.stringify(x).includes(name));
  const rel = entry?.relativePath ?? entry?.path ?? entry?.name;
  const dl = rel && await api('A', `/api/sessions/${sid}/workspace/${rel.split('/').map(encodeURIComponent).join('/')}`);
  log(id, { sid, agentId, token, r: pick(r, ['terminal', 'tools', 'text']), listStatus: list.status, entry,
    download: dl && { status: dl.status, body: String(dl.json).slice(0, 100) }, ok: String(dl?.json).includes(token) });
}

function sh(cmd) { console.log(`$ ${cmd}`); console.log(execSync(cmd, { encoding: 'utf8' }).trim()); }
function setPolicyB(overrides) {
  const base = JSON.parse(fs.readFileSync(POLICY_A, 'utf8'));
  fs.writeFileSync(POLICY_B, JSON.stringify({ ...base, ...overrides }, null, 2));
}

for (const id of process.argv.slice(2)) {
  console.log(`\n================ ${id} ================`);
  currentCase = id;
  try { await cases[id](); } catch (e) { expect('completed without exception', false, String(e.stack ?? e)); }
}
const failed = results.filter(r => !r.pass);
console.log(`\n================ SUMMARY ================\n${results.length - failed.length}/${results.length} checks passed`);
for (const f of failed) console.log(`FAIL ${f.id} ${f.label}`);
process.exitCode = failed.length ? 1 : 0;
