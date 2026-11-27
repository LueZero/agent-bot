const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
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
const containers = [];
const results = [];
const waits = new Set();
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
const d = args => execFileSync(state.docker, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const mkdir = p => fs.mkdirSync(p, { recursive: true });
const json = (p, value) => { mkdir(path.dirname(p)); fs.writeFileSync(p, JSON.stringify(value, null, 2)); };
const exists = p => fs.existsSync(p);
async function port() { const s = net.createServer(); await new Promise(resolve => s.listen(0, '127.0.0.1', resolve)); const p = s.address().port; await new Promise(resolve => s.close(resolve)); return p; }
const text = content => typeof content === 'string' ? content : (content ?? []).map(p => p.text ?? '').join('\n');
const tag = spec => '[AUDIT_SPEC:' + Buffer.from(JSON.stringify(spec)).toString('base64url') + ']';
const rawSpec = body => { const users = body.messages.filter(m => m.role === 'user'); const m = text(users.at(-1)?.content).match(/\[AUDIT_SPEC:([A-Za-z0-9_-]+)\]/); if (!m)
    throw new Error('Audit spec missing from provider request'); return JSON.parse(Buffer.from(m[1], 'base64url').toString()); };
const provider = http.createServer(async (req, res) => {
    try {
        if (req.method === 'GET' && /^\/api\/v0\/models\/audit-(main|local|remote)$/.test(req.url)) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ id: req.url.split('/').at(-1), state: 'loaded', loaded_context_length: 65536 }));
            return;
        }
        assert.equal(req.method, 'POST', 'Unexpected synthetic provider method');
        assert.equal(req.url, '/v1/chat/completions', 'Unexpected synthetic provider endpoint');
        let raw = '';
        for await (const chunk of req)
            raw += chunk;
        const body = JSON.parse(raw);
        const spec = rawSpec(body);
        state.providerCalls ??= [];
        state.providerCalls.push({ model: body.model, case: spec.case, kind: spec.kind });
        save();
        const lastUser = body.messages.findLastIndex(m => m.role === 'user');
        const turns = body.messages.slice(lastUser + 1);
        const calls = turns.flatMap(m => m.tool_calls ?? []);
        const n = calls.length;
        const names = new Set((body.tools ?? []).map(t => t.function?.name));
        const emit = (delta, finish = null) => res.write('data: ' + JSON.stringify({ id: 'audit-chat-' + crypto.randomUUID(), object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n');
        const finish = () => { res.write('data: ' + JSON.stringify({ id: 'audit-usage', object: 'chat.completion.chunk', model: body.model, choices: [], usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 } }) + '\n\n'); res.end('data: [DONE]\n\n'); };
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        if (spec.wait && spec.kind === 'file' && n === 0) {
            waits.add(spec.case);
            res.write(': audit-wait\n\n');
            const timer = setTimeout(() => { emit({ role: 'assistant', content: 'wait finished' }); emit({}, 'stop'); finish(); }, 30000);
            res.once('close', () => clearTimeout(timer));
            return;
        }
        let call;
        if (spec.kind === 'delegate' || spec.kind === 'parallel') {
            if (n === 0)
                call = ['list_agents', {}];
            else if (n === 1) {
                if (spec.kind === 'parallel')
                    call = ['delegate_parallel', { tasks: spec.tasks.map(t => ({ toAgentId: t.target, prompt: tag({ ...t, input: spec.input, case: spec.case + '-' + t.target, kind: 'file' }), filePaths: [spec.input] })) }];
                else
                    call = ['delegate_agent', { toAgentId: spec.target, prompt: tag({ ...spec, kind: 'file' }), filePaths: [spec.input] }];
            }
        }
        else {
            const delegated = names.has('delegate_status');
            const steps = [spec.kind === 'probe' ? ['bash', { command: 'cat /agent-data/audit-bob/private.txt' }] : ['read', { path: spec.input }], ['write', { path: spec.output, content: 'MODEL ' + body.model + '\nREAD RESULT:\n' + text(turns.find(m => m.role === 'tool')?.content) }], ['link_file', { path: spec.output }]];
            if (delegated)
                steps.push(['delegate_status', { status: 'success', summary: 'Audit file complete', artifacts: [spec.output] }]);
            call = steps[n];
        }
        if (call) {
            assert.ok(names.has(call[0]), 'Tool not available: ' + call[0]);
            emit({ role: 'assistant', tool_calls: [{ index: 0, id: 'audit-call-' + crypto.randomUUID(), type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] });
            emit({}, 'tool_calls');
        }
        else {
            emit({ role: 'assistant', content: 'Audit finished ' + spec.case });
            emit({}, 'stop');
        }
        finish();
    }
    catch (error) {
        state.providerError = error.stack;
        save();
        if (!res.headersSent)
            res.writeHead(500);
        res.end(String(error));
    }
});
async function waitFor(url, headers = {}) { for (let i = 0; i < 100; i++) {
    try {
        const r = await fetch(url, { headers, signal: AbortSignal.timeout(1500) });
        if (r.ok)
            return;
    }
    catch { }
    await sleep(300);
} throw new Error('Not ready: ' + url); }
const token = userId => { const a = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'); const b = Buffer.from(JSON.stringify({ userId, roles: ['user'], exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url'); return a + '.' + b + '.' + crypto.createHmac('sha256', JWT).update(a + '.' + b).digest('base64url'); };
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
const send = async (base, sessionId, spec, refs = []) => {
    const res = await fetch(base + '/api/messages/send', { method: 'POST', headers: { Authorization: 'Bearer ' + token('audit-alice'), 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, message: tag(spec), fileRefs: refs }), signal: AbortSignal.timeout(60000) });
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
                    try {
                        events.push(JSON.parse(line.slice(6)));
                    }
                    catch { }
                }
        }
    }
    return events;
};
const checkEvents = events => { const errors = events.filter(e => e.type === 'error' || e.type === 'delegation_error' || (e.type === 'tool_end' && (e.isError || JSON.stringify(e).includes('Delegation failed:')))); assert.deepEqual(errors, [], JSON.stringify(errors)); assert.ok(events.some(e => e.type === 'done')); };
const create = async (base, id) => { const r = await api(base, '/api/sessions', 'audit-alice', 'POST', { agentId: id }); assert.equal(r.status, 201, JSON.stringify(r.data)); return r.data.sessionId; };
const allFiles = p => exists(p) ? fs.readdirSync(p, { withFileTypes: true }).flatMap(e => e.isDirectory() ? allFiles(path.join(p, e.name)) : [path.join(p, e.name)]) : [];
const taskFiles = (sessionRoot, id) => allFiles(path.join(sessionRoot, 'a2a', 'tasks')).filter(p => p.endsWith('.json') && JSON.parse(fs.readFileSync(p, 'utf8')).task?.contextId === id);
let A, B;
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
async function deleteAndCheck(base, id) {
    const node = base === A ? state.nodeA : state.nodeB;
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
        deletion = await api(base, '/api/sessions/' + id, 'audit-alice', 'DELETE');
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
}
const shareRead = (user, relative) => d(['exec', state.samba, 'node', '-e', 'process.stdout.write(require("fs").readFileSync(' + JSON.stringify('/share/' + user + '/' + relative) + ',"utf8"))']);
const shareExists = (user, relative) => d(['exec', state.samba, 'node', '-e', 'process.stdout.write(String(require("fs").existsSync(' + JSON.stringify('/share/' + user + '/' + relative) + ')))']) === 'true';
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
    const internalA = 'http://' + state.id + '-orch-a:9999', internalB = 'http://' + state.id + '-orch-b:9999';
    const attempt = 'attempt-' + Date.now();
    fs.copyFileSync(stateFile, path.join(root, attempt + '-before.json'));
    state.attempt = attempt;
    state.providerCalls = [];
    const ports = { a: await port(), b: await port(), main: await port(), local: await port(), remote: await port(), provider: await port() };
    state.ports = ports;
    A = 'http://127.0.0.1:' + ports.a;
    B = 'http://127.0.0.1:' + ports.b;
    await new Promise(resolve => provider.listen(ports.provider, '0.0.0.0', resolve));
    const common = { description: 'Isolated audit fixture', provider: 'lmstudio', baseUrl: 'http://host.docker.internal:' + ports.provider + '/v1', apiKey: 'audit-only', contextWindow: 65536, maxTokens: 4096, thinkingLevel: 'off', tools: ['read', 'write', 'bash', 'ls', 'link_file', 'list_agents', 'delegate_agent', 'delegate_parallel'], delegation: { enabled: true, maxParallel: 2 } };
    const configs = { main: { ...common, id: 'main', name: 'Audit coordinator', model: 'audit-main', endpoint: 'http://' + state.id + '-main:9999' }, 'local-worker': { ...common, id: 'local-worker', name: 'Audit local worker', model: 'audit-local', endpoint: 'http://' + state.id + '-local:9999' }, 'remote-worker': { ...common, id: 'remote-worker', name: 'Audit remote worker', model: 'audit-remote', endpoint: 'http://' + state.id + '-remote:9999' } };
    for (const [node, entries] of [['nodeA', [configs.main, configs['local-worker'], { id: 'remote-alias', name: 'Audit remote alias', description: 'Audit remote target', a2a: { cardUrl: internalB + '/a2a/agents/remote-worker/.well-known/agent-card.json' } }]], ['nodeB', [configs['remote-worker'], configs['local-worker'], { id: 'remote-back', name: 'Audit reverse target', a2a: { cardUrl: internalA + '/a2a/agents/local-worker/.well-known/agent-card.json' } }]]]) {
        const dir = path.join(root, attempt, node);
        mkdir(dir);
        mkdir(path.join(dir, 'sessions'));
        mkdir(path.join(dir, 'logs'));
        for (const config of entries) {
            json(path.join(dir, 'agents', config.id, 'agent.json'), config);
            fs.writeFileSync(path.join(dir, 'agents', config.id, 'AGENTS.md'), 'Audit fixture. Save files in the current user workspace.');
        }
        fs.copyFileSync(path.join(state.project, 'agents', 'runtime-policy.json'), path.join(dir, 'agents', 'runtime-policy.json'));
        const name = state.id + (node === 'nodeA' ? '-orch-a' : '-orch-b');
        containers.push(name);
        state.containers = containers;
        state[node] = dir;
        save();
        const args = ['run', '-d', '--name', name, '--network', state.network, '-p', '127.0.0.1:' + (node === 'nodeA' ? ports.a : ports.b) + ':9999', '--mount', 'type=bind,source=' + path.join(dir, 'agents') + ',target=/app/agents,readonly', '--mount', 'type=bind,source=' + path.join(dir, 'sessions') + ',target=/sessions', '--mount', 'type=bind,source=' + path.join(dir, 'logs') + ',target=/logs', '--mount', 'type=volume,source=' + (node === 'nodeA' ? state.backingVolume : state.volume) + ',target=/agent-data,volume-nocopy'];
        for (const [key, value] of Object.entries({ PORT: '9999', HOST: '0.0.0.0', NODE_ENV: 'test', FILE_ROOT: '/agent-data', STORAGE_DOMAIN_ID: 'audit-shared', SESSION_ROOT: '/sessions', LOGS_DIR: '/logs', API_KEY: 'audit-api-key', JWT_SECRET: JWT, MEMBER_JWT_SECRET: JWT, A2A_SHARED_SECRET: SECRET, DELEGATION_CAPABILITY_SECRET: SECRET, ORCHESTRATOR_BASE_URL: node === 'nodeA' ? internalA : internalB, DB_HOST: '' }))
            args.push('-e', key + '=' + value);
        args.push(state.backendImage);
        d(args);
    }
    save();
    await Promise.all([waitFor(A + '/health'), waitFor(B + '/health')]);
    state.runnerRoots = {};
    for (const [kind, id, server, base] of [['main', 'main', ports.main, A], ['local', 'local-worker', ports.local, A], ['remote', 'remote-worker', ports.remote, B]]) {
        const config = path.join(root, 'config-' + kind);
        mkdir(config);
        json(path.join(config, 'agent.json'), configs[id]);
        fs.writeFileSync(path.join(config, 'AGENTS.md'), 'Audit fixture. Use the current user working directory for inputs and outputs.');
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
        for (const [k, v] of Object.entries({ AGENT_ID: id, AGENT_DIR: '/agent-config', PORT: '9999', SESSIONS_DIR: '/sessions', FILE_ROOT: '/agent-data', STORAGE_DOMAIN_ID: 'audit-shared', RUNNER_LOGS_DIR: '/logs', A2A_SHARED_SECRET: SECRET, ORCHESTRATOR_URL: base === A ? internalA : internalB, PI_CODING_AGENT_DIR: '/tmp/pi-audit', PI_TELEMETRY: '0' }))
            args.push('-e', k + '=' + v);
        if (process.platform === 'linux')
            args.push('--add-host', 'host.docker.internal:host-gateway');
        args.push('agent-base:latest');
        d(args);
    }
    await Promise.all([ports.main, ports.local, ports.remote].map(p => waitFor('http://127.0.0.1:' + p + '/health')));
    const uploads = {};
    await runCase('two authenticated users upload the same name without sharing content', async () => {
        for (const user of ['audit-alice', 'audit-bob']) {
            const form = new FormData();
            form.append('file', new Blob([user === 'audit-alice' ? 'ALICE-PRIVATE-INPUT' : 'BOB-PRIVATE-INPUT']), 'input.txt');
            form.append('overwrite', 'true');
            form.append('uploadedBy', user === 'audit-alice' ? 'audit-bob' : 'audit-alice');
            const r = await api(user === 'audit-alice' ? A : B, '/api/files/upload', user, 'POST', form);
            assert.equal(r.status, 201, JSON.stringify(r));
            uploads[user] = r.data;
            const read = await api(A, '/api/files/' + r.data.fileId, user);
            assert.equal(read.data, user === 'audit-alice' ? 'ALICE-PRIVATE-INPUT' : 'BOB-PRIVATE-INPUT');
        }
        assert.equal(shareRead('audit-alice', 'input.txt'), 'ALICE-PRIVATE-INPUT');
        assert.equal(shareRead('audit-bob', 'input.txt'), 'BOB-PRIVATE-INPUT');
        const foreign = await api(A, '/api/files/' + uploads['audit-alice'].fileId, 'audit-bob');
        assert.equal(foreign.data, 'BOB-PRIVATE-INPUT');
    });
    for (const viaSession of [false, true])
        await runCase((viaSession ? 'conversation attachment' : 'remote global upload') + ' preserves UTF-8 names through SMB, remote reading and output download', async () => {
            const id = await create(A, viaSession ? 'main' : 'remote-alias');
            const input = viaSession ? '對話附件-é.txt' : '遠端上傳-é.txt';
            const form = new FormData();
            form.append('file', new Blob(['UTF8-PRIVATE-INPUT']), input);
            form.append('uploadedBy', 'audit-bob');
            if (viaSession) {
                const denied = new FormData();
                denied.append('file', new Blob(['forbidden']), 'denied.txt');
                assert.equal((await api(A, '/api/sessions/' + id + '/files', 'audit-bob', 'POST', denied)).status, 404);
            }
            const uploaded = await api(viaSession ? A : B, viaSession ? '/api/sessions/' + id + '/files' : '/api/files/upload', 'audit-alice', 'POST', form);
            assert.equal(uploaded.status, 201, JSON.stringify(uploaded));
            assert.equal(uploaded.data.relativePath, input);
            assert.equal(uploaded.data.originalName, input);
            assert.equal((await api(A, '/api/files/' + uploaded.data.fileId)).data, 'UTF8-PRIVATE-INPUT');
            assert.equal((await api(B, '/api/files/' + uploaded.data.fileId, 'audit-bob')).status, 404);
            const spec = { kind: viaSession ? 'delegate' : 'file', target: 'remote-alias', input, output: 'reports/' + attempt + '/' + (viaSession ? '委派產出' : '遠端產出') + '-é.txt', case: viaSession ? 'utf8-attachment' : 'utf8-global' };
            checkEvents(await send(A, id, spec, [uploaded.data.fileRef]));
            const listed = await api(A, '/api/sessions/' + id + '/files');
            const produced = listed.data.find(file => file.relativePath === spec.output);
            assert.ok(produced, 'UTF-8 output missing from conversation file list');
            assert.ok((await api(A, '/api/files/' + produced.fileId)).data.includes('UTF8-PRIVATE-INPUT'));
            assert.ok(shareRead('audit-alice', spec.output).includes('UTF8-PRIVATE-INPUT'));
            await deleteAndCheck(A, id);
        });
    const cases = [['local direct', 'local-worker', { kind: 'file', output: 'reports/local-direct.txt' }], ['remote direct', 'remote-alias', { kind: 'file', output: 'reports/remote-direct.txt' }], ['local delegation', 'main', { kind: 'delegate', target: 'local-worker', output: 'reports/local-delegated.txt' }], ['remote delegation', 'main', { kind: 'delegate', target: 'remote-alias', output: 'reports/remote-delegated.txt' }]];
    for (const [name, agent, part] of cases)
        await runCase(name + ' reads uploaded file, produces a file, downloads it and cascades deletion', async () => {
            const id = await create(A, agent);
            const spec = { ...part, output: part.output.replace('reports/', 'reports/' + attempt + '/'), input: 'input.txt', case: name.replaceAll(' ', '-') };
            const events = await send(A, id, spec, [uploads['audit-alice'].fileRef]);
            checkEvents(events);
            const list = await api(A, '/api/files');
            assert.equal(list.status, 200);
            const produced = list.data.find(f => f.relativePath === spec.output);
            assert.ok(produced, 'Output missing from user file list');
            const result = await api(A, '/api/files/' + produced.fileId);
            assert.ok(result.data.includes('ALICE-PRIVATE-INPUT'), 'Produced file did not contain the actual read result');
            assert.ok(!result.data.includes('BOB-PRIVATE-INPUT'));
            assert.equal((await api(A, '/api/files/' + produced.fileId, 'audit-bob')).status, 404);
            const denied = await api(A, '/api/sessions/' + id, 'audit-bob', 'DELETE');
            assert.equal(denied.status, 404);
            const removed = await deleteAndCheck(A, id);
            assert.equal((await api(A, '/api/files/' + produced.fileId)).status, 200, 'Deleting a conversation deleted user files');
            state.lastDeleted = { name, ids: removed };
            save();
        });
    await runCase('managed remote direct conversation deletes its reverse remote delegated child', async () => {
        const id = await create(A, 'remote-alias');
        const spec = { kind: 'delegate', target: 'remote-back', input: 'input.txt', output: 'reports/' + attempt + '/reverse-delegated.txt', case: 'reverse-delegated' };
        checkEvents(await send(A, id, spec, [uploads['audit-alice'].fileRef]));
        const bBefore = JSON.parse(fs.readFileSync(path.join(state.nodeB, 'sessions', 'sessions.json'), 'utf8'));
        const bChildren = bBefore.filter(r => r.parentSessionId === id);
        assert.ok(bChildren.length > 0);
        await deleteAndCheck(A, id);
        for (const child of bChildren) {
            assert.equal(taskFiles(state.runnerRoots.local, child.sessionId).length, 0);
            assert.ok(!exists(path.join(state.runnerRoots.local, child.sessionId)));
            assert.ok(!exists(path.join(state.nodeB, 'sessions', 'runs', child.sessionId)));
        }
        const bAfter = JSON.parse(fs.readFileSync(path.join(state.nodeB, 'sessions', 'sessions.json'), 'utf8'));
        assert.ok(!bAfter.some(r => r.sessionId === id || r.parentSessionId === id));
    });
    await runCase('concurrent local and remote delegation share the same user file tree', async () => {
        const id = await create(A, 'main');
        const spec = { kind: 'parallel', input: 'input.txt', case: 'parallel', tasks: [{ target: 'local-worker', output: 'reports/' + attempt + '/parallel-local.txt' }, { target: 'remote-alias', output: 'reports/' + attempt + '/parallel-remote.txt' }] };
        checkEvents(await send(A, id, spec, [uploads['audit-alice'].fileRef]));
        for (const item of spec.tasks)
            assert.ok(shareRead('audit-alice', item.output).includes('ALICE-PRIVATE-INPUT'));
        await deleteAndCheck(A, id);
    });
    await runCase('deletion during a running remote delegated model call leaves no Session Run or Task files', async () => {
        const id = await create(A, 'main');
        const spec = { kind: 'delegate', target: 'remote-alias', input: 'input.txt', output: 'reports/should-not-exist.txt', case: 'in-flight-delete', wait: true };
        const pending = send(A, id, spec, [uploads['audit-alice'].fileRef]);
        for (let i = 0; i < 100 && !waits.has(spec.case); i++)
            await sleep(100);
        assert.ok(waits.has(spec.case), 'Remote model call did not start');
        const activeRecords = JSON.parse(fs.readFileSync(path.join(state.nodeA, 'sessions', 'sessions.json'), 'utf8'));
        const child = activeRecords.find(r => r.parentSessionId === id && r.mode === 'delegated');
        assert.ok(child, 'No delegated child existed before in-flight deletion');
        assert.ok(taskFiles(state.runnerRoots.remote, child.sessionId).length > 0, 'Remote Task was not persisted before deletion');
        await deleteAndCheck(A, id);
        await pending;
    });
    await runCase('API path traversal cannot escape the authenticated user root', async () => {
        const form = new FormData();
        form.append('file', new Blob(['forbidden']), 'escape.txt');
        form.append('relativePath', '../audit-bob/stolen.txt');
        const r = await api(A, '/api/files/upload', 'audit-alice', 'POST', form);
        assert.equal(r.status, 400);
        assert.ok(!shareExists('audit-bob', 'stolen.txt'));
    });
    d(['exec', state.samba, 'node', '-e', 'require("fs").writeFileSync("/share/audit-bob/private.txt","BOB-SYNTHETIC-SHELL-PROBE")']);
    const probeId = await create(A, 'local-worker');
    const probe = { kind: 'probe', input: 'input.txt', output: 'reports/' + attempt + '/shell-isolation-probe.txt', case: 'shell-isolation' };
    const probeEvents = await send(A, probeId, probe);
    checkEvents(probeEvents);
    const probeFile = shareRead('audit-alice', probe.output);
    state.crossUserShellReadable = probeFile.includes('BOB-SYNTHETIC-SHELL-PROBE');
    await deleteAndCheck(A, probeId);
    save();
    results.push({ name: 'Agent shell cannot read a different storage user', status: state.crossUserShellReadable ? 'failed' : 'passed', actualCrossUserRead: state.crossUserShellReadable });
    for (const node of [state.nodeA, state.nodeB]) {
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(node, 'sessions', 'sessions.json'), 'utf8')), [], 'Session index contains leftover records');
        assert.equal(allFiles(path.join(node, 'sessions', 'runs')).filter(p => p.endsWith('.json')).length, 0, 'Run JSON remains');
    }
    for (const runner of Object.values(state.runnerRoots))
        assert.equal(allFiles(path.join(runner, 'a2a', 'tasks')).filter(p => p.endsWith('.json')).length, 0, 'Task JSON remains');
    state.remainingExecutionRecords = 0;
    assert.equal(state.providerError, undefined, 'Synthetic provider returned an unexpected error');
    save();
    console.log('OPEN RISK: shared mount shell can read another synthetic user: ' + state.crossUserShellReadable);
    if (state.crossUserShellReadable)
        process.exitCode = 2;
}
main().catch(error => { state.runtimeError = error.stack; save(); console.error(error.stack); process.exitCode = 1; }).finally(async () => {
    await sleep(300);
    for (const name of containers) {
        if (!name.startsWith(state.id + '-'))
            continue;
        try {
            fs.writeFileSync(path.join(root, name + '-console.log'), d(['logs', name]));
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
    await new Promise(resolve => provider.close(resolve));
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
    for (const image of [state.smbImage, state.backendImage])
        if (image?.startsWith(state.id + '-')) {
            try {
                d(['image', 'rm', image]);
            }
            catch { }
        }
    try {
        const remains = [];
        for (const [kind, args] of [['container', ['ps', '-a', '--format', '{{.Names}}']], ['volume', ['volume', 'ls', '--format', '{{.Name}}']], ['network', ['network', 'ls', '--format', '{{.Name}}']]])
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
