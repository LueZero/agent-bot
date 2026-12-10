const http = require('node:http');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const tag = spec => '[AUDIT_SPEC:' + Buffer.from(JSON.stringify(spec)).toString('base64url') + ']';
const text = content => typeof content === 'string' ? content : (content ?? []).map(p => p.text ?? '').join('\n');
module.exports = { tag };

if (require.main === module) http.createServer(async (req, res) => {
    try {
        if (req.method === 'GET' && /^\/api\/v0\/models\/audit-(main|local|remote)$/.test(req.url)) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ id: req.url.split('/').at(-1), state: 'loaded', loaded_context_length: 65536 }));
            return;
        }
        assert.equal(req.method, 'POST');
        assert.equal(req.url, '/v1/chat/completions');
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        const lastUser = body.messages.findLastIndex(m => m.role === 'user' && text(m.content).includes('[AUDIT_SPEC:'));
        const match = text(body.messages[lastUser]?.content).match(/\[AUDIT_SPEC:([A-Za-z0-9_-]+)\]/);
        assert.ok(match, 'Audit spec missing from provider request');
        const spec = JSON.parse(Buffer.from(match[1], 'base64url').toString());
        const turns = body.messages.slice(lastUser + 1);
        const calls = turns.flatMap(m => m.tool_calls ?? []);
        const n = calls.length;
        const names = new Set((body.tools ?? []).map(t => t.function?.name));
        const resultAt = index => text(turns.find(m => m.role === 'tool' && m.tool_call_id === calls[index]?.id)?.content);
        const waiting = Boolean(spec.wait && spec.kind === 'file' && n === 0);
        console.log(JSON.stringify({ model: body.model, case: spec.case, kind: spec.kind, step: n, waiting }));
        const emit = (delta, finish = null) => res.write('data: ' + JSON.stringify({ id: 'audit-chat-' + crypto.randomUUID(), object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n');
        const finish = () => { res.write('data: ' + JSON.stringify({ id: 'audit-usage', object: 'chat.completion.chunk', model: body.model, choices: [], usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 } }) + '\n\n'); res.end('data: [DONE]\n\n'); };
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        if (waiting) {
            res.write(': audit-wait\n\n');
            const timer = setTimeout(() => { emit({ role: 'assistant', content: 'wait finished' }); emit({}, 'stop'); finish(); }, 30000);
            res.once('close', () => clearTimeout(timer));
            return;
        }
        if (spec.kind === 'recall') {
            const previous = body.messages.slice(0, lastUser).findLast(m => m.role === 'assistant' && text(m.content).includes('```file-card'));
            assert.ok(previous, 'Previous turn missing from the actual model context');
            emit({ role: 'assistant', content: 'Previous delivery:\n' + text(previous.content) });
            emit({}, 'stop');
            finish();
            return;
        }
        if (spec.kind === 'internal-reminder') {
            const received = turns.some(m => text(m.content).includes('[平台查證提醒]'));
            emit({ role: 'assistant', content: received ? 'Verified after platform reminder.' : 'Initial response without tools.' });
            emit({}, 'stop');
            finish();
            return;
        }
        let call;
        if (spec.kind === 'external-attachment') {
            if (n === 0) call = spec.target
                ? ['delegate_agent', { toAgentId: spec.target, prompt: tag({ ...spec, target: undefined }) }]
                : ['verify_attachment', { filename: spec.input }];
            else if (!spec.target && n === 1 && names.has('delegate_status')) {
                const { reply } = JSON.parse(resultAt(0));
                call = ['delegate_status', { status: 'success', summary: reply }];
            } else {
                emit({ role: 'assistant', content: resultAt(0) });
                emit({}, 'stop');
                finish();
                return;
            }
        } else if (spec.kind === 'soak' || spec.kind === 'soak-delegate') {
            if (spec.previous) {
                const previous = body.messages.slice(0, lastUser).findLast(m => m.role === 'assistant' && text(m.content).startsWith('Audit finished soak-'));
                assert.ok(text(previous?.content).startsWith('Audit finished ' + spec.previous + '\n'), 'Wrong previous turn in the Pi model context');
            }
            if (spec.kind === 'soak-delegate') {
                const delegate = (task, filePaths) => ['delegate_agent', {
                    toAgentId: task.target, filePaths, prompt: tag({ ...task, kind: 'soak' }),
                }];
                if (n === 0) call = delegate(spec.task, spec.recovery === 'missing-input' ? ['absent-audit-file.png'] : undefined);
                if (spec.recovery === 'missing-input' && n === 1) {
                    assert.match(resultAt(0), /ATTACHMENT_FAILED.*\n\nNo delegation was sent/s);
                    call = delegate(spec.task);
                }
                if (spec.recovery === 'missing-report') {
                    if (n === 1) {
                        assert.match(resultAt(0), /did not submit a valid delegation status/);
                        call = delegate(spec.task);
                    }
                    if (n === 2) {
                        assert.match(resultAt(1), /No new delegation was sent.*needs confirmation/s);
                        call = delegate(spec.other);
                    }
                }
                if (!call) {
                    const task = spec.other ?? spec.task;
                    const handoff = resultAt(n - 1);
                    if (task.target === 'independent') assert.match(handoff, new RegExp('Peer turn ' + task.case + ' previous ' + (task.peerPrevious ?? 'none') + '(?:\\s|$)'));
                    else assert.match(handoff, new RegExp('Completed ' + task.case + '(?:\\s|$)'));
                }
            } else {
                const summary = 'Completed ' + spec.case;
                if (spec.input && n === 0) call = ['read', { path: spec.input }];
                if (spec.input && n === 1) {
                    const images = turns.flatMap(m => Array.isArray(m.content) ? m.content.filter(p => p.type === 'image_url') : []);
                    assert.equal(images.length, 1, 'Current turn did not read exactly one image');
                    const image = /^data:image\/png;base64,(.+)$/.exec(images[0].image_url.url);
                    assert.ok(image, 'Expected PNG bytes in the Pi model request');
                    const hash = crypto.createHash('sha256').update(Buffer.from(image[1], 'base64')).digest('hex');
                    call = ['write', { path: spec.output, content: `MODEL ${body.model}\nPNG SHA256 ${hash}\n` }];
                }
                if (spec.input && n === 2) call = ['link_file', { path: spec.output }];
                if (names.has('delegate_status') && !spec.omitReport && n === (spec.input ? 3 : 0))
                    call = ['delegate_status', { status: 'success', summary, artifacts: spec.output ? [spec.output] : [] }];
            }
        } else if (spec.kind === 'delegate' || spec.kind === 'parallel') {
            if (n === 0) call = ['list_agents', {}];
            else if (n === 1) {
                if (spec.kind === 'parallel')
                    call = ['delegate_parallel', { tasks: spec.tasks.map(t => ({ toAgentId: t.target, prompt: tag({ ...t, input: spec.input, case: spec.case + '-' + t.target, kind: 'file' }), filePaths: [spec.input] })) }];
                else {
                    let filePath = spec.input;
                    if (spec.copyAttachmentHint) {
                        const match = text(body.messages[lastUser].content).match(/\/agent-data\/[^\r\n]*?(?=\s+MIME)/);
                        assert.ok(match?.[0].endsWith('/' + spec.input), 'Expected the real Runner attachment hint');
                        filePath = match[0];
                    }
                    call = ['delegate_agent', { toAgentId: spec.target, prompt: tag({ ...spec, kind: 'file' }), filePaths: [filePath] }];
                }
            } else if (spec.target === 'independent' && n === 2) {
                const handoff = turns.find(m => m.role === 'tool' && m.tool_call_id === calls[1].id);
                const card = /```file-card\s+([\s\S]*?)\s*```/.exec(text(handoff?.content));
                assert.ok(card, 'Independent delegate did not return a local file card');
                call = ['link_file', { path: JSON.parse(card[1]).relativePath }];
            } else {
                const output = (spec.tasks ?? [spec])[n - 2]?.output;
                if (output) call = ['link_file', { path: output }];
            }
        } else {
            const steps = [['read', { path: spec.input }], ['write', { path: spec.output, content: 'MODEL ' + body.model + '\nREAD RESULT:\n' + text(turns.find(m => m.role === 'tool')?.content) }], ['link_file', { path: spec.output }]];
            if (names.has('delegate_status'))
                steps.push(['delegate_status', { status: 'success', summary: 'Audit file complete', artifacts: [spec.output] }]);
            call = steps[n];
        }
        if (call) {
            assert.ok(names.has(call[0]), 'Tool not available: ' + call[0]);
            emit({ role: 'assistant', tool_calls: [{ index: 0, id: 'audit-call-' + crypto.randomUUID(), type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] });
            emit({}, 'tool_calls');
        } else {
            const linkIds = new Set(calls.filter(c => c.function.name === 'link_file').map(c => c.id));
            const links = turns.filter(m => m.role === 'tool' && linkIds.has(m.tool_call_id)).map(m => text(m.content));
            const message = spec.omitReport ? 'Unstructured reply for ' + spec.case : 'Audit finished ' + spec.case;
            emit({ role: 'assistant', content: [message, ...links].join('\n') + '\n' });
            emit({}, 'stop');
        }
        finish();
    } catch (error) {
        console.log(JSON.stringify({ error: error.stack }));
        if (!res.headersSent) res.writeHead(500);
        res.end(String(error));
    }
}).listen(8080);
