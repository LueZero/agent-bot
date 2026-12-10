const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { tag } = require('./audit-model.cjs');
const crypto = require('node:crypto');
const { crc32, deflateSync } = require('node:zlib');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const project = path.resolve(__dirname, '../..');
process.chdir(project);
const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bot-file-session-audit-')), 'state.json');
const dockerCandidates = [process.env.DOCKER_BIN, process.platform === 'win32' && path.join(process.env.LOCALAPPDATA ?? '', 'Programs/DockerDesktop/resources/bin/docker.exe'), process.platform === 'win32' && path.join(process.env.ProgramFiles ?? '', 'Docker/Docker/resources/bin/docker.exe')].filter(Boolean);
const state = { root: path.dirname(stateFile), id: 'audit-' + crypto.randomBytes(4).toString('hex'), project, docker: dockerCandidates.find(p => fs.existsSync(p)) ?? 'docker' };
const relativeRoot = path.relative(fs.realpathSync(os.tmpdir()), fs.realpathSync(state.root));
if (relativeRoot.startsWith('..') || path.isAbsolute(relativeRoot) || !path.basename(state.root).startsWith('agent-bot-file-session-audit-'))
    throw new Error('Audit data must stay in its dedicated temporary directory');
const root = state.root;
if (!/^audit-[a-z0-9]+$/.test(state.id))
    throw new Error('Invalid test resource prefix');
const SECRET = 'audit-session-shared-secret';
const JWT = 'audit-session-jwt-secret';
const liveModel = process.env.AUDIT_LIVE_MODEL ? JSON.parse(process.env.AUDIT_LIVE_MODEL) : undefined;
if (liveModel) {
    const url = new URL(liveModel.baseUrl);
    assert.ok(net.isIPv4(url.hostname) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(url.hostname),
        'Use an approved private test endpoint reachable from Docker');
    assert.ok(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash);
    assert.equal(typeof liveModel.id, 'string');
    assert.ok(Number.isInteger(liveModel.contextWindow) && liveModel.contextWindow > 0);
    assert.ok(liveModel.maxTokens === undefined || (Number.isInteger(liveModel.maxTokens) && liveModel.maxTokens > 0));
}
const containers = [];
const results = [];
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
const d = args => execFileSync(state.docker, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const mkdir = p => fs.mkdirSync(p, { recursive: true });
const json = (p, value) => { mkdir(path.dirname(p)); fs.writeFileSync(p, JSON.stringify(value, null, 2)); };
const exists = p => fs.existsSync(p);
async function port() { const s = net.createServer(); await new Promise(resolve => s.listen(0, '127.0.0.1', resolve)); const p = s.address().port; await new Promise(resolve => s.close(resolve)); return p; }
const providerCalls = () => d(['logs', state.provider]).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
async function waitForModel(testCase) {
    for (let i = 0; i < 80; i++) {
        if (providerCalls().some(row => row.case === testCase && row.waiting)) return;
        await sleep(100);
    }
    throw new Error('Remote model call did not start: ' + testCase);
}
async function waitFor(url, headers = {}) { for (let i = 0; i < 100; i++) {
    try {
        const r = await fetch(url, { headers, signal: AbortSignal.timeout(1500) });
        if (r.ok)
            return;
    }
    catch { }
    await sleep(300);
} throw new Error('Not ready: ' + url); }
const token = userId => { const a = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'); const b = Buffer.from(JSON.stringify({ userId, username: userId, roles: ['user'], exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url'); return a + '.' + b + '.' + crypto.createHmac('sha256', JWT).update(a + '.' + b).digest('base64url'); };
const api = async (base, p, user = 'audit-alice', method = 'GET', body) => {
    const res = await fetch(base + p, { method, headers: { Authorization: 'Bearer ' + token(user), ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}) }, body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(45000) });
    const raw = await res.text();
    let data;
    try {
        data = JSON.parse(raw);
    }
    catch {
        data = raw;
    }
    return { status: res.status, data };
};
const send = async (base, sessionId, spec, refs = [], runId, user = 'audit-alice', expectDuplicate = false) => {
    const res = await fetch(base + '/api/messages/send', { method: 'POST', headers: { Authorization: 'Bearer ' + token(user), 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, message: typeof spec === 'string' ? spec : tag(spec), fileRefs: refs, runId }), signal: AbortSignal.timeout(liveModel ? 360000 : 60000) });
    if (expectDuplicate) {
        assert.equal(res.status, 409);
        assert.equal((await res.json()).code, 'RUN_ALREADY_EXISTS');
        return;
    }
    if (res.status !== 200)
        throw new Error('Send failed ' + res.status + ': ' + await res.text());
    const events = [];
    let buffered = '';
    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
        buffered += decoder.decode(chunk, { stream: true });
        let pos;
        while ((pos = buffered.indexOf('\n\n')) >= 0) {
            const frame = buffered.slice(0, pos);
            buffered = buffered.slice(pos + 2);
            for (const line of frame.split('\n'))
                if (line.startsWith('data: ')) {
                    events.push(JSON.parse(line.slice(6)));
                }
        }
    }
    return events;
};
const checkEvents = (events, expectedToolError) => {
    const errors = events.filter(e => e.type === 'error' || e.type === 'delegation_error' || (e.type === 'tool_end' && (e.isError || e.details?.isError)));
    assert.deepEqual(errors.filter(e => !(expectedToolError && e.type === 'tool_end' && expectedToolError.test(JSON.stringify(e)))), [], JSON.stringify(errors));
    assert.equal(events.filter(e => e.type === 'done').length, 1);
};
const reply = events => events.filter(e => e.type === 'text_delta').map(e => e.delta).join('');
const cards = value => Array.from(value.matchAll(/```file-card\s+([\s\S]*?)\s*```/g), m => JSON.parse(m[1]));
const managedOutput = (model, input) => 'MODEL ' + model + '\nREAD RESULT:\n' + input;
function pngFor(sequence, color = [sequence, 42, 200], side = 1) {
    const chunk = (kind, bytes) => {
        const data = Buffer.concat([Buffer.from(kind), bytes]);
        const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
        length.writeUInt32BE(bytes.length);
        checksum.writeUInt32BE(crc32(data));
        return Buffer.concat([length, data, checksum]);
    };
    const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
    header.writeUInt32BE(side, 0);
    header.writeUInt32BE(side, 4);
    const row = Buffer.from([0, ...Array.from({ length: side }, () => color).flat()]);
    return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
        chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: side }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}
async function fetchBytes(route) {
    const res = await fetch(central + route, { headers: { Authorization: 'Bearer ' + token('audit-alice') }, signal: AbortSignal.timeout(10000) });
    assert.equal(res.status, 200);
    return Buffer.from(await res.arrayBuffer());
}
async function checkDelivery(id, events, output, expected, source = 'answer') {
    const linkResults = events.filter(e => e.type === 'tool_end' && e.toolName === 'link_file' && e.isError !== true);
    const delivered = source === 'delegation' ? events.flatMap(e => e.fileArtifacts ?? [])
        : source === 'link_file' ? linkResults.flatMap(e => typeof e.result === 'string'
            ? cards(e.result) : e.result.flatMap(block => block.type === 'text' ? cards(block.text) : []))
        : cards(reply(events));
    const card = delivered.find(c => c.relativePath === output);
    assert.ok(card, 'Missing file card: ' + output);
    const history = await api(central, '/api/sessions/' + id + '/messages');
    assert.equal(history.status, 200);
    const saved = source === 'delegation'
        ? history.data.flatMap(m => (m.blocks ?? []).filter(block => block.type === 'fileArtifact').map(block => block.card))
        : history.data.filter(m => source === 'link_file'
            ? m.role === 'toolResult' && m.toolName === 'link_file' && m.isError !== true
            : m.role === 'assistant').flatMap(m => cards(m.content));
    assert.ok(saved.some(c => c.relativePath === output && c.downloadPath === card.downloadPath), 'Delivery not restored from history');
    assert.match(card.downloadPath, /^\/api\/files\/[A-Za-z0-9_-]+$/);
    const downloaded = await fetch(central + card.downloadPath, { headers: { Authorization: 'Bearer ' + token('audit-alice') }, signal: AbortSignal.timeout(10000) });
    assert.equal(downloaded.status, 200);
    const bytes = Buffer.from(await downloaded.arrayBuffer());
    assert.deepEqual(bytes, Buffer.from(expected), 'Wrong bytes at the file-card link: ' + output);
    assert.equal(card.sizeBytes, bytes.length);
    assert.equal((await api(central, card.downloadPath, 'audit-bob')).status, 404);
    (state.deliveries ??= []).push({ output, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
    return card;
}
const create = async (base, id, user = 'audit-alice') => { const r = await api(base, '/api/sessions', user, 'POST', { agentId: id }); assert.equal(r.status, 201, JSON.stringify(r.data)); return r.data.sessionId; };
const allFiles = p => exists(p) ? fs.readdirSync(p, { withFileTypes: true }).flatMap(e => e.isDirectory() ? allFiles(path.join(p, e.name)) : [path.join(p, e.name)]) : [];
const taskFiles = (sessionRoot, id) => allFiles(path.join(sessionRoot, 'a2a', 'tasks')).filter(p => p.endsWith('.json') && JSON.parse(fs.readFileSync(p, 'utf8')).task?.contextId === id);
let central;
async function runCase(name, fn) { console.log('RUN ' + name); const start = Date.now(); try {
    await fn();
    results.push({ name, status: 'passed', ms: Date.now() - start });
    console.log('PASS ' + name);
}
catch (e) {
    results.push({ name, status: 'failed', error: e.stack });
    throw e;
}
finally {
    state.results = results;
    save();
} }
async function deleteAndCheck(id, user = 'audit-alice') {
    const node = state.central;
    const records = JSON.parse(fs.readFileSync(path.join(node, 'sessions', 'sessions.json'), 'utf8'));
    const ids = new Set([id]);
    let changed;
    do {
        changed = false;
        for (const r of records)
            if (ids.has(r.parentSessionId) && !ids.has(r.sessionId)) {
                ids.add(r.sessionId);
                changed = true;
            }
    } while (changed);
    let deletion;
    for (let i = 0; i < 15; i++) {
        deletion = await api(central, '/api/sessions/' + id, user, 'DELETE');
        if (deletion.status === 200)
            break;
        assert.equal(deletion.status, 202, JSON.stringify(deletion));
        await sleep(500);
    }
    assert.equal(deletion.status, 200, JSON.stringify(deletion));
    for (const sid of ids) {
        assert.ok(!exists(path.join(node, 'sessions', 'runs', sid)), 'Source Run directory remains: ' + sid);
        for (const runner of Object.values(state.runnerRoots)) {
            assert.ok(!exists(path.join(runner, sid)), 'Runner Session directory remains: ' + sid);
            assert.equal(taskFiles(runner, sid).length, 0, 'Task JSON remains: ' + sid);
        }
    }
    return [...ids];
}
async function liveSessions() {
    const rounds = 25;
    let failures = 0;
    const modes = [['local', 'local-worker'], ['mixed', 'main'], ['managed', 'remote-alias']];
    const selected = liveModel.modes ?? modes.map(([mode]) => mode);
    assert.ok(Array.isArray(selected) && selected.length && selected.every(mode => modes.some(([name]) => mode === name)), 'Unknown live scenario');
    for (const mode of [...new Set(selected)]) {
        const [, agent] = modes.find(([name]) => mode === name);
        const id = await create(central, agent);
        const detail = { mode, attempted: 0, completed: 0, pictures: 0, fileDeliveries: 0, turnFailures: [] };
        const sentMarkers = [];
        (state.live ??= []).push(detail);
        let previous;
        try {
            const value = (answer, label) => answer.match(new RegExp(`\\b${label}[\\x60* ]*=\\s*[\\x60*]*([A-Z0-9-]+)`, 'i'))?.[1];
            for (let turn = 1; turn <= rounds; turn++) {
                const target = mode === 'mixed' ? ['local-worker', 'remote-alias', 'remote-alias', 'local-worker'][(turn - 1) % 4] : undefined;
                const runId = `live-${mode}-${turn}`;
                const marker = 'AUDIT-' + crypto.randomBytes(4).toString('hex');
                sentMarkers.push(marker.toLowerCase());
                const output = `${runId}.txt`;
                const writeOutput = turn % 5 === 0;
                let file, color;
                if (turn % 2 === 0) {
                    const [label, rgb] = [['RED', [237, 0, 0]], ['GREEN', [0, 220, 0]], ['BLUE', [0, 0, 239]]][crypto.randomInt(3)];
                    color = label;
                    const bytes = pngFor(turn, rgb, 96);
                    const form = new FormData();
                    form.append('file', new Blob([bytes], { type: 'image/png' }), runId + '.png');
                    const uploaded = await api(central, '/api/sessions/' + id + '/files', 'audit-alice', 'POST', form);
                    assert.equal(uploaded.status, 201);
                    file = uploaded.data;
                    assert.deepEqual(await fetchBytes(`/api/sessions/${id}/files/${file.fileId}`), bytes);
                }
                const task = [target ? '以下是要原樣轉交給子代理人的工作：' : '只執行以下項目：',
                    ...(file ? [`只用 read 看本輪附件 ${file.originalName}。回報圖片底色，從 RED、GREEN、BLUE 選實際看到的一個，不是辨識文字。`] : []),
                    ...(writeOutput ? [`用 write 新建 ${output}，內容只寫 ${marker}；${target ? '將路徑列入 delegate_status.artifacts' : '用 link_file 交付'}。`] : []),
                    ...(!file && !writeOutput ? [`只確認收到 ${marker}；不用任何檔案工具。`] : []),
                ].join('\n');
                const message = [
                    target ? `請用 delegate_agent 委派給精確 ID ${target}，只委派一次。不要先或事後自行讀取附件、寫檔或連結檔案；平台會顯示子代理人交付的檔案卡。` : '',
                    task,
                    '以下是本對話最後答覆的格式，不是要轉交的工作。完整列出每一欄，每欄一行：',
                    `CURRENT=${marker}`,
                    ...(previous ? ['PREVIOUS=<從本對話上一輪助理回覆找出當時的 CURRENT；不是本輪值>'] : []),
                    ...(file ? ['IMAGE=<實際看到的顏色>'] : []),
                ].filter(Boolean).join('\n');
                const refs = file ? [file.fileRef] : [];
                const started = Date.now();
                detail.attempted++;
                const events = await send(central, id, message, refs, runId);
                assert.equal((await api(central, `/api/sessions/${id}/runs/${runId}`)).data.status, 'done');
                const answer = reply(events);
                const current = value(answer, 'CURRENT')?.toLowerCase();
                const childFileStep = (tool, name) => events.some(event => event.type === 'tool_progress' && event.toolName === 'delegate_agent' &&
                    event.text.split('\n').some(line => line.startsWith(`\u2713 ${tool}: `) && line.endsWith(name)));
                try {
                    checkEvents(events);
                    assert.equal(current, marker.toLowerCase(), 'Real model did not return the current marker');
                    if (previous) {
                        const history = await api(central, `/api/sessions/${id}/messages`);
                        assert.equal(history.status, 200);
                        assert.ok(history.data.some(entry => entry.role === 'assistant' && value(entry.content, 'CURRENT')?.toLowerCase() === previous),
                            'The previous response is missing from the persisted Session history');
                        assert.equal(value(answer, 'PREVIOUS')?.toLowerCase(), previous, 'Real model did not recall the previous marker');
                    }
                    if (target) {
                        const dispatched = events.filter(event => event.type === 'tool_start' && event.toolName === 'delegate_agent');
                        assert.deepEqual(dispatched.map(event => event.args?.toAgentId), [target], 'Incorrect or duplicate real-model delegation');
                        const handoff = events.find(event => event.type === 'tool_end' && event.toolName === 'delegate_agent');
                        assert.equal(handoff?.details?.delegationStatus?.status, 'success', 'Delegated work did not complete with a valid handoff');
                        assert.ok(!events.some(event => event.type === 'tool_start' && ['read', 'write', 'link_file'].includes(event.toolName)),
                            'MAIN used a file tool instead of letting the delegated Runner handle file operations');
                    }
                    if (file) {
                        const readImage = target
                            ? childFileStep('read', file.originalName)
                            : events.some(event => event.type === 'tool_end' && event.toolName === 'read' &&
                                event.result?.some(block => block.type === 'image'));
                        assert.ok(readImage, 'The expected Runner did not read the PNG');
                        assert.equal(value(answer, 'IMAGE')?.toUpperCase(), color, 'Real model did not identify the uploaded PNG color');
                        detail.pictures++;
                    }
                    if (writeOutput) {
                        if (target) assert.ok(childFileStep('write', output), 'The expected Runner did not write the deliverable');
                        await checkDelivery(id, events, output, marker, target ? 'delegation' : 'link_file');
                        detail.fileDeliveries++;
                    }
                    detail.completed++;
                    console.log(`  live ${mode}: ${turn}/${rounds}`);
                } catch (error) {
                    if (!(error instanceof assert.AssertionError)) throw error;
                    detail.turnFailures.push({ turn, message: error.message });
                    console.error(`Live ${mode} failed acceptance at turn ${turn}: ${error.message.split('\n')[0]}`);
                }
                (detail.responseMs ??= []).push(Date.now() - started);
                previous = current === marker.toLowerCase() ? current : undefined;
                save();
            }
            const history = await api(central, `/api/sessions/${id}/messages`);
            assert.equal(history.status, 200);
            assert.deepEqual(history.data.filter(entry => entry.role === 'user').map(entry => value(entry.content, 'CURRENT')?.toLowerCase()),
                sentMarkers, 'Persisted user messages differ from the 25 sent turns');
        } catch (error) {
            detail.failure = error.message;
            console.error(`Live ${mode} stopped after ${detail.attempted} send attempts: ${error.message}`);
        } finally {
            await deleteAndCheck(id);
            save();
        }
        if (detail.failure || detail.turnFailures.length) failures++;
    }
    assert.equal(failures, 0, 'One or more real-model scenarios did not meet the acceptance criteria');
}

async function soakSessions(attempt, ports, peer) {
    const rounds = 25;
    let imageSequence = 0;
    const history = id => api(central, '/api/sessions/' + id + '/messages');
    for (const [mode, agent] of [['local', 'local-worker'], ['mixed', 'main'], ['managed', 'remote-alias'], ['peer', 'independent']]) {
        await runCase(`25 consecutive turns with PNGs: ${mode}`, async () => {
            const id = await create(central, agent);
            const started = Date.now();
            const deliveries = [];
            let previous, peerPrevious, final;
            const expectedChildren = [];
            for (let turn = 1; turn <= rounds; turn++) {
                const key = `soak-${mode}-${turn}`;
                if (mode === 'managed' && turn === 13) {
                    d(['restart', '--time', '5', state.id + '-central', state.id + '-remote']);
                    await Promise.all([waitFor(central + '/health'), waitFor('http://127.0.0.1:' + ports.remote + '/health')]);
                    assert.equal((await history(id)).data.filter(m => m.role === 'user').length, turn - 1);
                }
                let file, bytes;
                if (turn % 2 === 1) {
                    bytes = pngFor(++imageSequence);
                    const form = new FormData();
                    form.append('file', new Blob([bytes], { type: 'image/png' }), key + '.png');
                    const result = await api(central, '/api/sessions/' + id + '/files', 'audit-alice', 'POST', form);
                    assert.equal(result.status, 201, JSON.stringify(result.data));
                    file = result.data;
                    assert.deepEqual(await fetchBytes('/api/sessions/' + id + '/files/' + file.fileId), bytes);
                }
                const target = mode === 'mixed' ? ['local-worker', 'remote-alias', 'independent'][(turn - 1) % 3] : agent;
                const spec = { kind: 'soak', case: key, ...(mode === 'peer' ? { peerPrevious } : { previous }) };
                const input = file?.relativePath;
                const output = input && `reports/${attempt}/${key}.txt`;
                let deliveryTarget = target;
                if (mode === 'mixed') {
                    spec.kind = 'soak-delegate';
                    spec.recovery = turn === 4 ? 'missing-input' : turn === 5 ? 'missing-report' : undefined;
                    spec.task = { target, case: key + '-child', input, ...(target === 'independent' ? { peerPrevious } : { output }) };
                    if (spec.recovery === 'missing-report') {
                        spec.task = { target, case: key + '-unreported', omitReport: true };
                        spec.other = { target: 'local-worker', case: key + '-child', input, output };
                        deliveryTarget = spec.other.target;
                    }
                    const tasks = [spec.task, spec.other].filter(Boolean);
                    expectedChildren.push(...tasks.filter(t => t.target !== 'independent').map(t => [
                        t.case, t.target === 'local-worker' ? 'audit-local' : 'audit-remote',
                    ]));
                } else Object.assign(spec, { input, output });
                const refs = file ? [file.fileRef] : [];
                const runId = key;
                const events = await send(central, id, spec, refs, runId);
                checkEvents(events, spec.recovery === 'missing-input' ? /ATTACHMENT_FAILED.*No delegation was sent/s :
                    spec.recovery === 'missing-report' ? /No new delegation was sent.*needs confirmation/s : undefined);
                const answer = reply(events);
                if (mode === 'peer') assert.ok(answer.startsWith(`Peer turn ${key} previous ${peerPrevious ?? 'none'}`));
                else assert.ok(answer.startsWith(`Audit finished ${key}\n`), answer);
                const recorded = await api(central, '/api/sessions/' + id + '/runs/' + runId);
                assert.equal(recorded.status, 200, JSON.stringify(recorded));
                assert.equal(recorded.data.status, 'done', JSON.stringify(recorded.data));
                if (file) {
                    const publicOutput = deliveryTarget === 'independent';
                    const card = mode === 'mixed' ? events.flatMap(event => event.fileArtifacts ?? [])[0] : cards(answer)[0];
                    const model = deliveryTarget === 'local-worker' ? 'audit-local' : 'audit-remote';
                    const expected = publicOutput ? bytes : `MODEL ${model}\nPNG SHA256 ${crypto.createHash('sha256').update(bytes).digest('hex')}\n`;
                    if (publicOutput) assert.match(card?.relativePath ?? '', /^a2a-imports\/[a-f0-9-]+\/returned\.png$/);
                    if (mode === 'mixed') assert.deepEqual(cards(answer), [], 'Verified delivery must not depend on MAIN copying a card');
                    deliveries.push([await checkDelivery(id, events, publicOutput ? card.relativePath : output, expected, mode === 'mixed' ? 'delegation' : 'answer'), expected, file.fileId]);
                } else assert.deepEqual(cards(answer), [], 'An attachment from a previous turn leaked into a new turn');
                if (target === 'independent') peerPrevious = mode === 'peer' ? key : spec.task.case;
                previous = key;
                final = { spec, refs, runId, answer };
                if (turn % 5 === 0) console.log(`  ${mode}: ${turn}/${rounds} turns`);
            }
            const beforeReplay = d(['logs', mode === 'peer' ? peer : state.provider]);
            const local = mode === 'local' || mode === 'mixed';
            const replay = await send(central, id, final.spec, final.refs, final.runId, 'audit-alice', local);
            if (!local) {
                checkEvents(replay);
                assert.equal(reply(replay), final.answer);
            }
            assert.equal(d(['logs', mode === 'peer' ? peer : state.provider]), beforeReplay, 'Run replay invoked the target again');
            const transcript = await history(id);
            assert.equal(transcript.status, 200);
            assert.equal(transcript.data.filter(m => m.role === 'user').length, rounds);
            const answers = transcript.data.filter(m => m.role === 'assistant').map(m => m.content ?? '');
            for (let turn = 1; turn <= rounds; turn++) {
                const key = `soak-${mode}-${turn}`;
                assert.ok(answers.some(answer => answer.startsWith(mode === 'peer' ? `Peer turn ${key} previous ` : `Audit finished ${key}\n`)), `Missing history for ${key}`);
            }
            const listed = await api(central, '/api/sessions/' + id + '/files');
            assert.equal(listed.status, 200);
            assert.equal(new Set(deliveries.map(([card]) => card.downloadPath)).size, 13, 'A later turn overwrote an earlier delivery');
            for (const [card, expected, fileId] of deliveries) {
                assert.ok(listed.data.some(file => file.fileId === fileId));
                assert.deepEqual(await fetchBytes(card.downloadPath), Buffer.from(expected));
            }
            if (mode === 'mixed') {
                const actual = providerCalls().filter(row => row.case?.startsWith('soak-mixed-') && row.kind === 'soak' && row.step === 0)
                    .map(row => [row.case, row.model]);
                assert.deepEqual(actual, expectedChildren, 'Missing or duplicate managed dispatch during mixed turns');
            }
            assert.equal((await api(central, '/api/sessions/' + id + '/messages', 'audit-bob')).status, 404);
            const deleted = await deleteAndCheck(id);
            assert.equal(deleted.length, mode === 'mixed' ? 4 : 1, 'Unexpected number of delegated Session records');
            const [first, expected, firstFile] = deliveries[0];
            assert.deepEqual(await fetchBytes(first.downloadPath), Buffer.from(expected), 'Conversation deletion removed user files');
            assert.equal((await api(central, '/api/files/' + firstFile, 'audit-alice', 'DELETE')).status, 200);
            assert.equal((await api(central, '/api/files/' + firstFile)).status, 404);
            (state.soak ??= []).push({ mode, rounds, uploadedPngs: deliveries.length, fileDeliveries: deliveries.length, ms: Date.now() - started });
        });
    }
}
async function provisionSmb() {
    if (state.smbProbe?.passed)
        return;
    mkdir(path.join(root, 'share'));
    json(path.join(root, 'share', '.agent-storage.json'), { storageDomainId: 'audit-shared', version: 1 });
    const context = path.join(root, 'samba');
    mkdir(context);
    fs.writeFileSync(path.join(context, 'Dockerfile'), 'FROM agent-base:latest\nUSER root\nRUN apk add --no-cache samba-server samba-common-tools && adduser -D -H auditfiles && printf "audit-password\\naudit-password\\n" | smbpasswd -a -s auditfiles\nCOPY smb.conf /etc/samba/smb.conf\nENTRYPOINT ["/usr/sbin/smbd"]\nCMD ["--foreground", "--no-process-group", "--debug-stdout"]\n');
    fs.writeFileSync(path.join(context, 'smb.conf'), '[global]\n  workgroup = WORKGROUP\n  security = user\n  server min protocol = SMB3\n  map to guest = never\n  load printers = no\n  disable spoolss = yes\n  smb ports = 445\n  log level = 0\n[agent-data]\n  path = /share\n  read only = no\n  valid users = auditfiles\n  force user = node\n  force group = node\n  create mask = 0666\n  force create mode = 0666\n  directory mask = 0777\n  force directory mode = 0777\n');
    state.smbImage = state.id + '-smb:local';
    save();
    console.log('Building isolated Samba fixture');
    d(['build', '--pull=false', '-t', state.smbImage, context]);
    state.network = state.id;
    save();
    d(['network', 'create', state.network]);
    state.samba = state.id + '-smb';
    save();
    state.backingVolume = state.id + '-server-data';
    save();
    d(['volume', 'create', state.backingVolume]);
    d(['run', '--rm', '--name', state.id + '-init-share', '--entrypoint', 'sh', '--mount', 'type=volume,source=' + state.backingVolume + ',target=/share', '--mount', 'type=bind,source=' + path.join(root, 'share', '.agent-storage.json') + ',target=/marker,readonly', 'agent-base:latest', '-c', 'chmod 0777 /share; cp /marker /share/.agent-storage.json']);
    d(['run', '-d', '--name', state.samba, '--network', state.network, '--mount', 'type=volume,source=' + state.backingVolume + ',target=/share', state.smbImage]);
    state.smbIP = d(['inspect', state.samba, '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}']);
    save();
    await sleep(1500);
    const options = JSON.parse(execFileSync(state.docker, ['compose', '--env-file', '.env.example', '-f', 'docker-compose.yml', '-f', 'docker-compose.smb.yml', 'config', '--no-env-resolution', '--format', 'json'], { encoding: 'utf8', env: { ...process.env, SMB_SHARE: '//' + state.smbIP + '/agent-data', SMB_USERNAME: 'auditfiles', SMB_PASSWORD: 'audit-password', SMB_DOMAIN: '', SMB_SERVER_ADDR: '', STORAGE_DOMAIN_ID: 'audit-shared' } })).volumes['agent-shared-smb'];
    assert.equal(options.driver_opts.type, 'cifs');
    state.volume = state.id + '-shared';
    save();
    d(['volume', 'create', '--driver', options.driver, ...Object.entries(options.driver_opts).flatMap(([key, value]) => ['--opt', key + '=' + value]), state.volume]);
    const marker = d(['run', '--rm', '--name', state.id + '-probe', '--entrypoint', 'sh', '--mount', 'type=volume,source=' + state.volume + ',target=/agent-data,volume-nocopy', 'agent-base:latest', '-c', 'cat /agent-data/.agent-storage.json && printf smb-roundtrip-ok > /agent-data/.audit-smb-probe']);
    assert.equal(d(['exec', state.samba, 'cat', '/share/.audit-smb-probe']), 'smb-roundtrip-ok');
    state.smbProbe = { passed: true, marker: JSON.parse(marker), protocol: 'SMB3 negotiated using the actual Compose driver options' };
    save();
}
async function prepareBackendImage() {
    const context = path.join(root, 'backend-image');
    mkdir(context);
    for (const file of ['package.json', 'package-lock.json'])
        fs.copyFileSync(path.join(state.project, file), path.join(context, file));
    fs.cpSync(path.join(state.project, 'dist'), path.join(context, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(context, 'Dockerfile'), 'FROM agent-base:latest\nUSER root\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci --omit=dev --ignore-scripts\nCOPY dist ./dist\nUSER node\nENTRYPOINT ["node"]\nCMD ["dist/index.js"]\n');
    state.backendImage = state.id + '-backend:local';
    save();
    console.log('Building isolated Orchestrator fixture');
    d(['build', '--pull=false', '-t', state.backendImage, context]);
    const runner = path.join(root, 'runner-image');
    mkdir(runner);
    for (const file of ['package.json', 'package-lock.json'])
        fs.copyFileSync(path.join(state.project, 'container', 'runner', file), path.join(runner, file));
    fs.writeFileSync(path.join(runner, 'Dockerfile'), 'FROM agent-base:latest\nWORKDIR /app\nCOPY --chown=node:node package*.json ./\nUSER node\nRUN npm ci --omit=dev --ignore-scripts\nUSER root\n');
    state.runnerImage = state.id + '-runner:local';
    save();
    d(['build', '--pull=false', '-t', state.runnerImage, runner]);
}
const shareRead = (user, relative) => d(['exec', state.samba, 'node', '-e', 'process.stdout.write(require("fs").readFileSync(' + JSON.stringify('/share/' + user + '/' + relative) + ',"utf8"))']);
function verifyExecutionCleanup() {
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state.central, 'sessions', 'sessions.json'), 'utf8')), [], 'Session index contains leftover records');
    assert.equal(allFiles(path.join(state.central, 'sessions', 'runs')).filter(p => p.endsWith('.json')).length, 0, 'Run JSON remains');
    for (const runner of Object.values(state.runnerRoots))
        assert.equal(allFiles(path.join(runner, 'a2a', 'tasks')).filter(p => p.endsWith('.json')).length, 0, 'Task JSON remains');
    state.remainingExecutionRecords = 0;
    state.providerCalls = providerCalls();
    assert.deepEqual(state.providerCalls.filter(row => row.error), [], 'Synthetic provider returned an unexpected error');
    save();
}
async function main() {
    await provisionSmb();
    assert.equal(state.smbProbe?.passed, true, 'Actual SMB mount did not pass');
    await runCase('FileService performs user-scoped uploads, locking, rename and deletion over real CIFS', async () => {
        const raw = d(['run', '--rm', '--name', state.id + '-file-service', '--user', '1000:1000', '--entrypoint', 'node', '-e', 'NODE_ENV=test', '-e', 'FILE_ROOT=/agent-data', '-e', 'STORAGE_DOMAIN_ID=audit-shared', '--mount', 'type=bind,source=' + path.join(state.project, 'dist') + ',target=/app/backend-dist,readonly', '--mount', 'type=bind,source=' + path.join(state.project, 'test/e2e/cifs-file-service-probe.mjs') + ',target=/app/cifs-file-service-probe.mjs,readonly', '--mount', 'type=volume,source=' + state.volume + ',target=/agent-data,volume-nocopy', 'agent-base:latest', '/app/cifs-file-service-probe.mjs']);
        state.cifsFileService = JSON.parse(raw);
        assert.equal(state.cifsFileService.cifsFileService, 'passed');
        save();
    });
    await prepareBackendImage();
    const internal = 'http://' + state.id + '-central:9999';
    const attempt = 'attempt-' + Date.now();
    fs.copyFileSync(stateFile, path.join(root, attempt + '-before.json'));
    state.attempt = attempt;
    state.providerCalls = [];
    const ports = { central: await port(), main: await port(), local: await port(), remote: await port() };
    state.ports = ports;
    central = 'http://127.0.0.1:' + ports.central;
    state.provider = state.id + '-model';
    containers.push(state.provider);
    d(['run', '-d', '--name', state.provider, '--network', state.network, '--read-only', '--user', 'node', '--cap-drop=ALL', '--entrypoint', 'node', '--mount', 'type=bind,source=' + path.join(__dirname, 'audit-model.cjs') + ',target=/audit-model.cjs,readonly', 'agent-base:latest', '/audit-model.cjs']);
    const peer = state.id + '-independent', peerOrigin = 'http://' + peer + ':8080';
    containers.push(peer);
    d(['run', '-d', '--name', peer, '--network', state.network, '--read-only', '--user', 'node', '--cap-drop=ALL', '--entrypoint', 'node',
        '-e', 'PEER_ORIGIN=' + peerOrigin, '-e', 'DOWNLOAD_ORIGIN=' + internal, '--mount', 'type=bind,source=' + path.join(__dirname, 'independent-card.mjs') + ',target=/app/independent-card.mjs,readonly', state.runnerImage, '/app/independent-card.mjs']);
    const common = { description: 'Isolated audit fixture', provider: 'audit-model', apiKey: 'audit-only', contextWindow: liveModel?.contextWindow ?? 65536, maxTokens: liveModel?.maxTokens ?? 4096, thinkingLevel: 'off', tools: ['read', 'write', 'ls', 'link_file', 'list_agents', 'delegate_agent', 'delegate_parallel'], delegation: { enabled: true, maxParallel: 2 } };
    const configs = { main: { ...common, id: 'main', name: 'Audit coordinator', model: 'audit-main', endpoint: 'http://' + state.id + '-main:9999' }, 'local-worker': { ...common, id: 'local-worker', name: 'Audit local worker', model: 'audit-local', endpoint: 'http://' + state.id + '-local:9999' }, 'remote-worker': { ...common, id: 'remote-worker', name: 'Audit remote worker', model: 'audit-remote', endpoint: 'http://' + state.id + '-remote:9999' } };
    {
        const entries = [configs.main, configs['local-worker'], { id: 'remote-alias', name: 'Audit remote alias',
            description: 'Standalone Runner on CIFS', a2a: { cardUrl: configs['remote-worker'].endpoint + '/.well-known/agent-card.json' },
            delegation: { enabled: true, allowedTargets: ['local-worker'], maxParallel: 1 } },
            { id: 'independent', name: 'Independent CSV service', description: 'Public A2A test peer without any shared file mount', a2a: { cardUrl: peerOrigin + '/card', auth: 'none' } }];
        const dir = path.join(root, attempt, 'central');
        mkdir(dir);
        mkdir(path.join(dir, 'sessions'));
        mkdir(path.join(dir, 'logs'));
        for (const config of entries) {
            json(path.join(dir, 'agents', config.id, 'agent.json'), config);
            fs.writeFileSync(path.join(dir, 'agents', config.id, 'AGENTS.md'), 'Audit fixture. Save files in the current user workspace.');
        }
        fs.copyFileSync(path.join(state.project, 'agents', 'runtime-policy.json'), path.join(dir, 'agents', 'runtime-policy.json'));
        const name = state.id + '-central';
        containers.push(name);
        state.containers = containers;
        state.central = dir;
        save();
        const args = ['run', '-d', '--name', name, '--network', state.network, '-p', '127.0.0.1:' + ports.central + ':9999', '--mount', 'type=bind,source=' + path.join(dir, 'agents') + ',target=/app/agents,readonly', '--mount', 'type=bind,source=' + path.join(dir, 'sessions') + ',target=/sessions', '--mount', 'type=bind,source=' + path.join(dir, 'logs') + ',target=/logs', '--mount', 'type=volume,source=' + state.backingVolume + ',target=/agent-data,volume-nocopy'];
        for (const [key, value] of Object.entries({ PORT: '9999', HOST: '0.0.0.0', NODE_ENV: 'test', FILE_ROOT: '/agent-data', STORAGE_DOMAIN_ID: 'audit-shared', SESSION_ROOT: '/sessions', LOGS_DIR: '/logs', API_KEY: 'audit-api-key', JWT_SECRET: JWT, MEMBER_JWT_SECRET: JWT, A2A_SHARED_SECRET: SECRET, DELEGATION_CAPABILITY_SECRET: 'audit-central-capability-only', ORCHESTRATOR_BASE_URL: internal, DB_HOST: '' }))
            args.push('-e', key + '=' + value);
        args.push(state.backendImage);
        d(args);
    }
    save();
    await waitFor(central + '/health');
    state.runnerRoots = {};
    for (const [kind, id, server] of [['main', 'main', ports.main], ['local', 'local-worker', ports.local], ['remote', 'remote-worker', ports.remote]]) {
        const config = path.join(root, 'config-' + kind);
        mkdir(config);
        const modelId = liveModel?.id ?? configs[id].model;
        const verifyAttachment = kind === 'local' && !liveModel;
        json(path.join(config, 'agent.json'), { ...configs[id], model: modelId,
            ...(verifyAttachment ? { tools: [...configs[id].tools, 'verify_attachment'] } : {}),
        });
        json(path.join(config, 'models.json'), { providers: { [common.provider]: {
            baseUrl: liveModel?.baseUrl ?? 'http://' + state.provider + ':8080/v1', api: 'openai-completions', apiKey: 'audit-only',
            models: [{ id: modelId, input: ['text', 'image'], contextWindow: common.contextWindow, maxTokens: common.maxTokens,
                reasoning: Boolean(liveModel), compat: { maxTokensField: 'max_tokens', ...(liveModel ? { thinkingFormat: 'qwen' } : {}) } }],
        } } });
        fs.writeFileSync(path.join(config, 'AGENTS.md'), kind === 'main'
            ? 'Audit fixture. For a requested delegation, discover available agents and delegate the selected inputs to the requested target. Let the target create and link its own outputs; do not copy or create those files yourself.'
            : 'Audit fixture. Use the current user working directory for inputs and outputs.');
        if (verifyAttachment) {
            mkdir(path.join(config, 'tools'));
            fs.copyFileSync(path.join(__dirname, 'tools', 'verify-attachment.mjs'), path.join(config, 'tools', 'verify-attachment.mjs'));
        }
        const sessions = path.join(root, attempt, 'runner-' + kind);
        mkdir(sessions);
        state.runnerRoots[kind] = sessions;
        const logs = path.join(root, attempt, 'logs-' + kind);
        mkdir(logs);
        const name = state.id + '-' + kind;
        containers.push(name);
        state.containers = containers;
        save();
        const args = ['run', '-d', '--name', name, '--network', state.network, '-p', '127.0.0.1:' + server + ':9999', '--mount', 'type=bind,source=' + config + ',target=/agent-config,readonly', '--mount', 'type=bind,source=' + sessions + ',target=/sessions', '--mount', 'type=bind,source=' + logs + ',target=/logs', '--mount', 'type=bind,source=' + path.join(state.project, 'container', 'runner', 'dist') + ',target=/app/dist,readonly'];
        args.push('--mount', kind === 'remote' ? 'type=volume,source=' + state.volume + ',target=/agent-data,volume-nocopy' : 'type=volume,source=' + state.backingVolume + ',target=/agent-data,volume-nocopy');
        for (const [k, v] of Object.entries({ AGENT_ID: id, AGENT_DIR: '/agent-config', PORT: '9999', SESSIONS_DIR: '/sessions', FILE_ROOT: '/agent-data', STORAGE_DOMAIN_ID: 'audit-shared', RUNNER_LOGS_DIR: '/logs', A2A_SHARED_SECRET: SECRET, ORCHESTRATOR_URL: internal, ORCHESTRATOR_BASE_URL: internal, PI_CODING_AGENT_DIR: '/tmp/pi-audit', PI_TELEMETRY: '0',
            ...(verifyAttachment ? { AUDIT_ATTACHMENT_PEER_URL: peerOrigin } : {}),
        }))
            args.push('-e', k + '=' + v);
        args.push(state.runnerImage);
        d(args);
    }
    await Promise.all([ports.main, ports.local, ports.remote].map(p => waitFor('http://127.0.0.1:' + p + '/health')));
    const packages = ['@a2a-js/sdk', '@earendil-works/pi-coding-agent', '@earendil-works/pi-agent-core', '@earendil-works/pi-ai', 'proxy-addr'];
    const versions = 'Object.fromEntries(' + JSON.stringify(packages) + '.map(p=>[p,require("./node_modules/"+p+"/package.json").version]))';
    const locked = JSON.parse(fs.readFileSync(path.join(state.project, 'container', 'runner', 'package-lock.json'))).packages;
    state.runnerVersions = JSON.parse(d(['exec', state.id + '-remote', 'node', '-p', 'JSON.stringify(' + versions + ')']));
    assert.deepEqual(state.runnerVersions, Object.fromEntries(packages.map(p => [p, locked['node_modules/' + p].version])));
    if (liveModel) {
        try { await liveSessions(); }
        finally { verifyExecutionCleanup(); }
        return;
    }
    await runCase('An external tool sends a selected PNG URL to a separate HTTP fixture', async () => {
        const filename = 'external-audit.png';
        const seen = () => d(['logs', peer]).split(/\r?\n/).filter(line => line.includes('"attachmentReceived":true')).map(line => JSON.parse(line).sha256);
        for (const [agent, target, sequence] of [['local-worker', undefined, 201], ['main', 'local-worker', 202]]) {
            const id = await create(central, agent);
            const bytes = pngFor(sequence);
            const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
            const form = new FormData();
            form.append('file', new Blob([bytes], { type: 'image/png' }), filename);
            form.append('relativePath', `external-attachment/${agent}/${filename}`);
            const uploaded = await api(central, `/api/sessions/${id}/files`, 'audit-alice', 'POST', form);
            assert.equal(uploaded.status, 201, JSON.stringify(uploaded));
            const before = seen();
            const spec = { kind: 'external-attachment', case: 'external-attachment-' + agent, input: filename, target };
            const events = await send(central, id, spec, [uploaded.data.fileRef], spec.case);
            checkEvents(events);
            assert.ok(reply(events).includes('PNG SHA256 ' + sha256), 'The tool did not return the receipt from the actual download');
            assert.doesNotMatch(reply(events), /attachment-download\?ticket=/);
            assert.deepEqual(seen(), [...before, sha256], 'Incorrect content or duplicated external request');
            if (!target) {
                const denied = await send(central, id, { ...spec, case: 'external-attachment-unselected' }, [], 'external-attachment-unselected');
                checkEvents(denied, /Attachment must be selected exactly once/);
                assert.ok(denied.some(event => event.type === 'tool_end' && event.toolName === 'verify_attachment' && event.isError === true));
                assert.deepEqual(seen(), [...before, sha256], 'An unselected file was sent to the external fixture');
            }
            await deleteAndCheck(id);
        }
    });
    if (process.argv.includes('--soak-only')) {
        await soakSessions(attempt, ports, peer);
        verifyExecutionCleanup();
        return;
    }
    await runCase('a platform verification reminder reaches the model without appearing as a user message', async () => {
        const id = await create(central, 'local-worker');
        const prompt = '請確認目前專案的流程。 ' + tag({ kind: 'internal-reminder', case: 'internal-reminder' });
        const events = await send(central, id, prompt, [], 'internal-reminder');
        checkEvents(events);
        assert.match(reply(events), /Verified after platform reminder/);
        const history = await api(central, `/api/sessions/${id}/messages`);
        assert.equal(history.status, 200);
        assert.deepEqual(history.data.filter(entry => entry.role === 'user').map(entry => entry.content), [prompt]);
        await deleteAndCheck(id);
    });
    const uploads = {};
    await runCase('two authenticated users upload the same name without sharing content', async () => {
        for (const user of ['audit-alice', 'audit-bob']) {
            const form = new FormData();
            form.append('file', new Blob([user === 'audit-alice' ? 'ALICE-PRIVATE-INPUT' : 'BOB-PRIVATE-INPUT']), 'input.txt');
            form.append('overwrite', 'true');
            form.append('uploadedBy', user === 'audit-alice' ? 'audit-bob' : 'audit-alice');
            const r = await api(central, '/api/files/upload', user, 'POST', form);
            assert.equal(r.status, 201, JSON.stringify(r));
            uploads[user] = r.data;
            const read = await api(central, '/api/files/' + r.data.fileId, user);
            assert.equal(read.data, user === 'audit-alice' ? 'ALICE-PRIVATE-INPUT' : 'BOB-PRIVATE-INPUT');
        }
        assert.equal(shareRead('audit-alice', 'input.txt'), 'ALICE-PRIVATE-INPUT');
        assert.equal(shareRead('audit-bob', 'input.txt'), 'BOB-PRIVATE-INPUT');
        const foreign = await api(central, '/api/files/' + uploads['audit-alice'].fileId, 'audit-bob');
        assert.equal(foreign.data, 'BOB-PRIVATE-INPUT');
    });
    await runCase('two users concurrently select one remote Runner with identical input and output names', async () => {
        const users = ['audit-alice', 'audit-bob'];
        const ids = await Promise.all(users.map(user => create(central, 'remote-alias', user)));
        const output = 'reports/' + attempt + '/same-name.txt';
        const events = await Promise.all(users.map((user, i) => send(central, ids[i], {
            kind: 'file', input: 'input.txt', output, case: 'simultaneous-' + user,
        }, [uploads[user].fileRef], 'same-member-run-id', user)));
        for (const [i, user] of users.entries()) {
            checkEvents(events[i]);
            const [card] = cards(reply(events[i]));
            assert.equal(card.relativePath, output);
            assert.match(card.downloadPath, /^\/api\/files\/[A-Za-z0-9_-]+$/);
            const received = await api(central, card.downloadPath, user);
            assert.equal(received.status, 200);
            assert.equal(received.data, managedOutput('audit-remote', i === 0 ? 'ALICE-PRIVATE-INPUT' : 'BOB-PRIVATE-INPUT'));
            const ownHistory = '/api/sessions/' + ids[i] + '/messages';
            assert.equal((await api(central, ownHistory, users[1 - i])).status, 404);
            assert.ok((await api(central, ownHistory, user)).data.filter(m => m.role === 'assistant').flatMap(m => cards(m.content)).some(c => c.relativePath === output));
            await deleteAndCheck(ids[i], user);
        }
    });
    for (const viaSession of [false, true])
        await runCase((viaSession ? 'conversation attachment' : 'global upload') + ' preserves UTF-8 names through SMB, remote reading and output download', async () => {
            const id = await create(central, viaSession ? 'main' : 'remote-alias');
            const input = viaSession ? '對話附件-é.txt' : '遠端上傳-é.txt';
            const form = new FormData();
            const content = 'UTF8-PRIVATE-INPUT：雪-é\n第二行';
            form.append('file', new Blob([content]), input);
            form.append('uploadedBy', 'audit-bob');
            if (viaSession) {
                const denied = new FormData();
                denied.append('file', new Blob(['forbidden']), 'denied.txt');
                assert.equal((await api(central, '/api/sessions/' + id + '/files', 'audit-bob', 'POST', denied)).status, 404);
            }
            const uploaded = await api(central, viaSession ? '/api/sessions/' + id + '/files' : '/api/files/upload', 'audit-alice', 'POST', form);
            assert.equal(uploaded.status, 201, JSON.stringify(uploaded));
            assert.equal(uploaded.data.relativePath, input);
            assert.equal(uploaded.data.originalName, input);
            assert.equal((await api(central, '/api/files/' + uploaded.data.fileId)).data, content);
            assert.equal((await api(central, '/api/files/' + uploaded.data.fileId, 'audit-bob')).status, 404);
            const spec = { kind: viaSession ? 'delegate' : 'file', target: 'remote-alias', input, copyAttachmentHint: viaSession, output: 'reports/' + attempt + '/' + (viaSession ? '委派產出' : '遠端產出') + '-é.txt', case: viaSession ? 'utf8-attachment' : 'utf8-global' };
            const events = await send(central, id, spec, [uploaded.data.fileRef]);
            checkEvents(events);
            await checkDelivery(id, events, spec.output, managedOutput('audit-remote', content));
            const listed = await api(central, '/api/sessions/' + id + '/files');
            const produced = listed.data.find(file => file.relativePath === spec.output);
            assert.ok(produced, 'UTF-8 output missing from conversation file list');
            await deleteAndCheck(id);
        });
    const cases = [['local direct', 'local-worker', { kind: 'file', output: 'reports/local-direct.txt' }], ['remote direct', 'remote-alias', { kind: 'file', output: 'reports/remote-direct.txt' }], ['local delegation', 'main', { kind: 'delegate', target: 'local-worker', output: 'reports/local-delegated.txt' }], ['remote delegation', 'main', { kind: 'delegate', target: 'remote-alias', output: 'reports/remote-delegated.txt' }]];
    for (const [name, agent, part] of cases)
        await runCase(name + ' reads uploaded file, produces a file, downloads it and cascades deletion', async () => {
            const id = await create(central, agent);
            const spec = { ...part, output: part.output.replace('reports/', 'reports/' + attempt + '/'), input: 'input.txt', case: name.replaceAll(' ', '-') };
            const events = await send(central, id, spec, [uploads['audit-alice'].fileRef]);
            checkEvents(events);
            const list = await api(central, '/api/files');
            assert.equal(list.status, 200);
            const produced = list.data.find(f => f.relativePath === spec.output);
            assert.ok(produced, 'Output missing from user file list');
            const card = await checkDelivery(id, events, spec.output, managedOutput(name.startsWith('local') ? 'audit-local' : 'audit-remote', 'ALICE-PRIVATE-INPUT'));
            if (part.kind === 'file') {
                if (name === 'remote direct') {
                    await checkDelivery(id, events, spec.output, managedOutput('audit-remote', 'ALICE-PRIVATE-INPUT'), 'link_file');
                    d(['restart', '--time', '5', state.id + '-remote', state.id + '-central']);
                    await Promise.all([waitFor(central + '/health'), waitFor('http://127.0.0.1:' + ports.remote + '/health')]);
                    const restored = await api(central, '/api/sessions/' + id + '/messages');
                    assert.equal(restored.status, 200);
                    assert.ok(restored.data.filter(m => m.role === 'assistant').flatMap(m => cards(m.content)).some(c => c.downloadPath === card.downloadPath));
                }
                const next = await send(central, id, { kind: 'recall', case: 'recall' });
                checkEvents(next);
                assert.deepEqual(cards(reply(next)), [card], 'Second turn did not recall the first delivery');
                assert.equal((await api(central, '/api/sessions/' + id + '/messages', 'audit-bob')).status, 404);
            }
            const denied = await api(central, '/api/sessions/' + id, 'audit-bob', 'DELETE');
            assert.equal(denied.status, 404);
            const removed = await deleteAndCheck(id);
            assert.equal((await api(central, '/api/files/' + produced.fileId)).status, 200, 'Deleting a conversation deleted user files');
            state.lastDeleted = { name, ids: removed };
            save();
        });
    await runCase('managed remote direct conversation delegates centrally and deletes its local child', async () => {
        const id = await create(central, 'remote-alias');
        const spec = { kind: 'delegate', target: 'local-worker', input: 'input.txt', output: 'reports/' + attempt + '/onward-delegated.txt', case: 'onward-delegated' };
        const events = await send(central, id, spec, [uploads['audit-alice'].fileRef]);
        checkEvents(events);
        await checkDelivery(id, events, spec.output, managedOutput('audit-local', 'ALICE-PRIVATE-INPUT'), 'delegation');
        const index = () => JSON.parse(fs.readFileSync(path.join(state.central, 'sessions', 'sessions.json'), 'utf8'));
        const children = index().filter(r => r.parentSessionId === id);
        assert.deepEqual(children.map(r => [r.parentAgentId, r.agentId, r.userId]), [['remote-alias', 'local-worker', 'audit-alice']]);
        await deleteAndCheck(id);
        assert.ok(!index().some(r => r.sessionId === id || r.parentSessionId === id));
    });
    await runCase('concurrent local and remote delegation share the same user file tree', async () => {
        const id = await create(central, 'main');
        const spec = { kind: 'parallel', input: 'input.txt', case: 'parallel', tasks: [{ target: 'local-worker', output: 'reports/' + attempt + '/parallel-local.txt' }, { target: 'remote-alias', output: 'reports/' + attempt + '/parallel-remote.txt' }] };
        const events = await send(central, id, spec, [uploads['audit-alice'].fileRef]);
        checkEvents(events);
        for (const item of spec.tasks)
            await checkDelivery(id, events, item.output, managedOutput(item.target === 'local-worker' ? 'audit-local' : 'audit-remote', 'ALICE-PRIVATE-INPUT'), 'delegation');
        await deleteAndCheck(id);
    });
    for (const direct of [true, false])
        await runCase('independent Card ' + (direct ? 'direct chat, continuation and replay' : 'delegation') + ' imports the generated CSV without an SMB mount', async () => {
            const id = await create(central, direct ? 'independent' : 'main');
            const spec = direct ? 'Convert the attachment to CSV' : { kind: 'delegate', target: 'independent', input: 'input.txt', case: 'independent-delegate' };
            const prompt = () => send(central, id, spec, [uploads['audit-alice'].fileRef], 'run-' + id);
            const events = await prompt();
            checkEvents(events);
            const [card] = cards(reply(events));
            assert.match(card?.relativePath ?? '', /^a2a-imports\/[a-f0-9-]+\/result\.csv$/);
            await checkDelivery(id, events, card.relativePath, 'source,bytes\nALICE-PRIVATE-INPUT,19\n');
            if (direct) {
                const calls = d(['logs', peer]);
                checkEvents(await prompt());
                assert.equal(d(['logs', peer]), calls, 'Replaying a completed Run resent the A2A Message');
                const next = await send(central, id, 'What was the previous input?');
                checkEvents(next);
                assert.equal(reply(next), 'Previous input: ALICE-PRIVATE-INPUT');
            } else {
                const next = await send(central, id, { ...spec, case: 'independent-delegate-again' }, [uploads['audit-alice'].fileRef]);
                checkEvents(next);
                assert.equal(JSON.parse(d(['logs', peer]).split(/\r?\n/).at(-1)).continued, true, 'Second delegation lost its assigned peer context');
                const [nextCard] = cards(reply(next));
                assert.notEqual(nextCard.relativePath, card.relativePath, 'Repeated import overwrote the first result');
                await checkDelivery(id, next, nextCard.relativePath, 'source,bytes\nALICE-PRIVATE-INPUT,19\n');
            }
            await deleteAndCheck(id);
            assert.equal((await api(central, card.downloadPath)).status, 200);
        });
    await runCase('a busy remote direct conversation only accepts its owner stopping the active Run', async () => {
        const id = await create(central, 'remote-alias');
        const runId = 'hold-' + id;
        const spec = { kind: 'file', input: 'input.txt', output: 'reports/not-written-on-stop.txt', case: 'in-flight-stop', wait: true };
        await Promise.all([send(central, id, spec, [uploads['audit-alice'].fileRef], runId), (async () => {
            await waitForModel(spec.case);
            const busy = await send(central, id, 'Another turn', [], 'busy-' + id);
            assert.ok(busy.some(e => e.type === 'error' && e.code === 'SESSION_BUSY'), JSON.stringify(busy));
            const stop = user => api(central, '/api/messages/abort', user, 'POST', { sessionId: id, runId });
            assert.equal((await stop('audit-bob')).status, 404);
            const stopped = await stop('audit-alice');
            assert.equal(stopped.status, 200, JSON.stringify(stopped));
            assert.equal(stopped.data.stopped, true);
        })()]);
        const ledger = await api(central, '/api/sessions/' + id + '/runs/' + runId);
        assert.equal(ledger.status, 200);
        assert.equal(ledger.data.errorCode, 'CANCELLED', JSON.stringify(ledger.data));
        assert.equal((await api(central, '/api/sessions/' + id + '/runtime?agentId=remote-alias')).data.state, 'idle');
        await deleteAndCheck(id);
    });
    await runCase('deletion during a running remote delegated model call leaves no Session Run or Task files', async () => {
        const id = await create(central, 'main');
        const spec = { kind: 'delegate', target: 'remote-alias', input: 'input.txt', output: 'reports/should-not-exist.txt', case: 'in-flight-delete', wait: true };
        const pending = send(central, id, spec, [uploads['audit-alice'].fileRef]);
        await waitForModel(spec.case);
        const activeRecords = JSON.parse(fs.readFileSync(path.join(state.central, 'sessions', 'sessions.json'), 'utf8'));
        const child = activeRecords.find(r => r.parentSessionId === id && r.mode === 'delegated');
        assert.ok(child, 'No delegated child existed before in-flight deletion');
        assert.ok(taskFiles(state.runnerRoots.remote, child.sessionId).length > 0, 'Remote Task was not persisted before deletion');
        await deleteAndCheck(id);
        await pending;
    });
    await soakSessions(attempt, ports, peer);
    verifyExecutionCleanup();
}
main().catch(error => { state.runtimeError = error.stack; save(); console.error(error.stack); process.exitCode = 1; }).finally(async () => {
    await sleep(300);
    for (const name of containers) {
        if (!name.startsWith(state.id + '-'))
            continue;
        try {
            const output = require('node:child_process').spawnSync(state.docker, ['logs', name], { encoding: 'utf8' });
            if (output.error) throw output.error;
            fs.writeFileSync(path.join(root, name + '-console.log'), (output.stdout ?? '') + (output.stderr ?? ''));
        }
        catch { }
        try {
            d(['rm', '-f', name]);
        }
        catch { }
    }
    if (state.samba) {
        try {
            const snapshot = path.join(root, 'share-snapshot');
            mkdir(snapshot);
            d(['cp', state.samba + ':/share/.', snapshot]);
        }
        catch { }
    }
    for (const name of [state.samba])
        if (name?.startsWith(state.id + '-')) {
            try {
                d(['rm', '-f', name]);
            }
            catch { }
        }
    for (const volume of new Set([state.volume, state.backingVolume, state.id + '-shared', state.id + '-shared-v3']))
        if (volume?.startsWith(state.id + '-')) {
            try {
                d(['volume', 'rm', volume]);
            }
            catch { }
        }
    if (state.network === state.id) {
        try {
            d(['network', 'rm', state.network]);
        }
        catch { }
    }
    for (const image of [state.smbImage, state.backendImage, state.runnerImage])
        if (image?.startsWith(state.id + '-')) {
            try {
                d(['image', 'rm', image]);
            }
            catch { }
        }
    try {
        const remains = [];
        for (const [kind, args] of [['container', ['ps', '-a', '--format', '{{.Names}}']], ['volume', ['volume', 'ls', '--format', '{{.Name}}']], ['network', ['network', 'ls', '--format', '{{.Name}}']], ['image', ['image', 'ls', '--format', '{{.Repository}}']]])
            for (const name of d(args).split(/\r?\n/).filter(Boolean))
                if (name === state.id || name.startsWith(state.id + '-'))
                    remains.push({ kind, name });
        assert.deepEqual(remains, [], 'Audit fixture cleanup is incomplete');
        state.fixtureCleanup = 'confirmed';
    } catch (error) {
        state.cleanupError = error.stack;
        console.error(error.stack);
        process.exitCode = 1;
    }
    state.results = results;
    state.finished = true;
    save();
    console.log('Audit evidence: ' + root);
});
