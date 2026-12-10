import { ApiError, core, encodedPath, escapeHtml, json, nativeId, relativePath, workspaceContext, type Row, type WorkspaceContext } from './context';
import { activeRun, controlRun, detachRun, startRun, subscribeRun, restoreRun, observeRun, runtimeSnapshot, runtimeStatus, updateRuntimeStatus, waitForRun } from './runtime';
import { nativeMessage } from './wire';
import { contextUsage, nativeSessionStats } from './usage';
import { clearDraft, pruneWorkspaceDrafts } from '../../../vendor/pi-web/chat/lib/draft-store';
import { deleteSessionViewSnapshot, pruneWorkspaceSessionViews } from '../../../vendor/pi-web/chat/lib/session-view-cache';
// Capture credentials for each workspace operation. Old async work cannot use a new login.
function assertOwner(context: WorkspaceContext) { if (context.userId !== workspaceContext().userId) throw new DOMException('Workspace changed', 'AbortError'); }
async function request(context: WorkspaceContext,path:string,init:RequestInit={}) { assertOwner(context); const response=await core(path,init,context.token); assertOwner(context); return response; }
async function requestJson(context: WorkspaceContext, path: string, init?: RequestInit) {
    const response = await request(context, path, init);
    const data = response.status === 429 ? await response.json().catch(() => ({})) : await response.json();
    assertOwner(context);
    if (!response.ok) throw new ApiError(data?.error ?? (response.status === 429 ? 'Too many requests, please try again later' : response.statusText),
        response.status, data?.code, response.headers.get('Retry-After') ?? undefined);
    return data;
}
const metadata = new Map<string, Row>();
function forgetSession(context: WorkspaceContext, id: string) {
    assertOwner(context);
    detachRun(context, id);
    clearDraft(id);
    deleteSessionViewSnapshot(id);
    for (const [scope, saved] of metadata) if (scope.startsWith(context.userId + ':')) {
        for (const entries of [saved.names, saved.previews, saved.state?.sessions, saved.state?.readAt]) if (entries) delete entries[id];
    }
}
function reconcileBrowserSessions(context: WorkspaceContext, ids: Set<string>) {
    assertOwner(context);
    pruneWorkspaceDrafts(ids);
    pruneWorkspaceSessionViews(ids);
    const prefix = 'pi-chat:run:' + context.userId + ':';
    for (const key of Object.keys(localStorage)) if (key.startsWith(prefix) && !ids.has(key.slice(prefix.length))) forgetSession(context, key.slice(prefix.length));
}
async function ui(context: WorkspaceContext, body?: Row) { const value = await requestJson(context, '/api/workspace/ui?agentId=' + encodeURIComponent(context.agentId), body ? { method: 'POST', body: JSON.stringify(body) } : undefined); metadata.set(context.userId + ':' + context.agentId, value); return value; }
function model(context: WorkspaceContext) { const agent = context.agent; return agent.model ? { id: agent.model, modelId: agent.model, name: agent.model, provider: agent.provider ?? 'configured', contextWindow: agent.contextWindow, input: ['text', 'image'] } : null; }
function sessionRow(raw: Row, names: Row = {}, previews: Row = {}) { const id = nativeId(raw.agentId, raw.id ?? raw.sessionId), parentAgent = raw.displayParentAgentId ?? raw.parentAgentId, parentSession = raw.displayParentSessionId ?? raw.parentSessionId, parent = parentAgent && parentSession ? nativeId(parentAgent, parentSession) : undefined; return { id, path: id, cwd: '/workspace', name: names[id], firstMessage: raw.firstPrompt ?? previews[id] ?? '', created: raw.createdAt, modified: raw.lastActiveAt ?? raw.createdAt, messageCount: raw.turnCount ?? 0, platformSessionId: raw.id ?? raw.sessionId, platformAgentId: raw.agentId, platformReadOnly: raw.readOnly === true || raw.mode !== 'direct', platformParentId: parent, ...(parent ? { relation: { kind: 'subagent', parentSessionId: parent, name: raw.agentId, agentId: raw.agentId } } : {}), tokenUsage: raw.tokenUsage, mode: raw.mode }; }
async function catalog(context: WorkspaceContext) { const [raw, saved] = await Promise.all([requestJson(context, '/api/sessions'), ui(context)]); const rows = raw.map((value: Row) => sessionRow(value, saved.names, saved.previews)); reconcileBrowserSessions(context, new Set<string>(rows.map((row: Row) => row.id))); for (const row of rows)
    restoreRun(context, row); const visible = new Set(rows.filter((row: Row) => row.platformAgentId === context.agentId).map((row: Row) => row.id)); let changed = true; while (changed) {
    changed = false;
    for (const row of rows)
        if (row.platformParentId && visible.has(row.platformParentId) && !visible.has(row.id)) {
            visible.add(row.id);
            changed = true;
        }
} return rows.filter((row: Row) => visible.has(row.id)).map((row: Row) => { if (row.platformParentId && !visible.has(row.platformParentId)) {
    const { relation, ...standalone } = row;
    return standalone;
} return row; }); }
async function record(context: WorkspaceContext, id: string) { const all: Row[] = await requestJson(context, '/api/sessions'), row = all.find(raw => nativeId(raw.agentId, raw.id ?? raw.sessionId) === id); if (!row)
    throw new ApiError('Session unavailable', 404); return sessionRow(row, metadata.get(context.userId + ':' + context.agentId)?.names); }
function writable(row: Row) { if (row.platformReadOnly)
    throw new ApiError('Delegated sessions are read-only', 403); }
async function targetContext(context: WorkspaceContext, row: Row) { if (row.platformAgentId === context.agentId)
    return context; const agent = await requestJson(context, '/api/agents/' + encodeURIComponent(row.platformAgentId)); return { ...context, agentId: row.platformAgentId, agent }; }
async function detail(context: WorkspaceContext, row: Row) {
    const [messages, effective, metering] = await Promise.all([
        requestJson(context, `/api/sessions/${encodeURIComponent(row.platformSessionId)}/messages?agentId=${encodeURIComponent(row.platformAgentId)}`) as Promise<Row[]>,
        targetContext(context, row),
        requestJson(context, `/api/sessions/${encodeURIComponent(row.platformSessionId)}/stats?agentId=${encodeURIComponent(row.platformAgentId)}&live=0`).catch(() => null),
    ]);
    const m = model(effective);
    const native = messages.map(message => ({ ...nativeMessage(message as any), ...(message.role === 'assistant' ? { provider: m?.provider ?? '', model: m?.id ?? '', stopReason: 'stop' } : {}) })), ids = messages.map((message, i) => String(message.id ?? 'message-' + i));
    const first = messages.find(message => message.role === 'user')?.content, preview = typeof first === 'string' ? first.replace(/\s+/g, ' ').slice(0, 240) : '';
    if (preview && metadata.get(context.userId + ':' + context.agentId)?.previews?.[row.id] !== preview)
        await ui(context, { preview: { id: row.id, value: preview } });
    const tree: Row[] = [];
    let previous: Row | undefined;
    native.forEach((message, i) => { const node = { entry: { type: 'message', id: ids[i], parentId: ids[i - 1] ?? null, timestamp: messages[i].timestamp, message }, children: [] as Row[] }; if (previous)
        previous.children.push(node);
    else
        tree.push(node); previous = node; });
    const stats = nativeSessionStats(row, native, metering);
    return { sessionId: row.id, filePath: row.id, cwd: '/workspace', tree, treeFormat: 'full', leafId: ids.at(-1) ?? null, context: { messages: native, entryIds: ids, oldestEntryId: ids[0] ?? null, hasMore: false, turnsBefore: 0, model: m, thinkingLevel: effective.agent.thinkingLevel ?? 'off' }, stats };
}
function hasRunEvidence(snapshot: Row) {
    return snapshot.state === 'running' || snapshot.state === 'cancelling'
        || (snapshot.state === 'unknown' && Boolean(snapshot.activeRun?.runId));
}
async function state(context: WorkspaceContext, row: Row) {
    const [snapshot, effective] = await Promise.all([
        runtimeSnapshot(context, row), targetContext(context, row),
    ]);
    // Older stats endpoints restore unloaded Sessions. Only read live metrics
    // after the new observation endpoint has confirmed an already loaded Session.
    const live = snapshot.loaded && snapshot.availability === 'available';
    const stats = await requestJson(context, `/api/sessions/${encodeURIComponent(row.platformSessionId)}/stats?agentId=${encodeURIComponent(row.platformAgentId)}&live=${live ? 1 : 0}`).catch(() => null);
    const busy = hasRunEvidence(snapshot) || !!activeRun(context.userId, row.id);
    return { isStreaming: busy, isPromptRunning: busy, isCompacting: busy && snapshot.activeRun?.kind === 'compaction', isRunning: busy,
        model: snapshot.model === undefined ? model(effective) : snapshot.model, thinkingLevel: snapshot.thinkingLevel ?? effective.agent.thinkingLevel ?? 'off',
        tools: snapshot.capabilities?.tools?.map((tool: Row) => tool.name) ?? [], toolsResolved: snapshot.capabilities?.resolved === true,
        queuedMessages: snapshot.queues?.supported ? { steering: snapshot.queues.steering, followUp: snapshot.queues.followUp } : null,
        queueSnapshotAvailable: snapshot.queues?.supported === true, platformRuntime: snapshot,
        contextUsage: contextUsage(stats?.contextUsage),
        systemPrompt: '角色、模型與工具由執行端管理；完整 System Prompt 不公開。', extensionStatuses: [], extensionWidgets: [], messages: [] };
}
async function runningSessions(context: WorkspaceContext, rows: Row[]) {
    const running = new Set<string>(rows.filter(row => activeRun(context.userId, row.id)).map(row => row.id));
    for (let offset = 0; offset < rows.length; offset += 32) {
        const batch = rows.slice(offset, offset + 32);
        const result = await requestJson(context, '/api/sessions/runtime', { method: 'POST', body: JSON.stringify({ sessions: batch.map(row => ({ sessionId: row.platformSessionId, agentId: row.platformAgentId })) }) });
        for (const snapshot of result.sessions) {
            const row = batch.find(row => row.platformSessionId === snapshot.sessionId && row.platformAgentId === snapshot.agentId);
            if (row && runtimeStatus(context.userId, row.id)) updateRuntimeStatus(context, row, snapshot);
            if (row && hasRunEvidence(snapshot)) { observeRun(context, row, snapshot); running.add(row.id); }
        }
    }
    return [...running];
}
async function files(context: WorkspaceContext) { return await requestJson(context, '/api/files') as Row[]; }
function filePath(value: string, root = false) { return relativePath(value.startsWith('workspace') ? '/' + value : value, root); }
async function readFile(context: WorkspaceContext, path: string) { const response = await request(context, '/api/files/path/' + encodedPath(path)); if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new ApiError(error.error ?? 'File unavailable', response.status);
} return response; }
async function references(text: string, context: WorkspaceContext) { const parts = text.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/g); let count = 0; for (let i = 0; i < parts.length; i += 2) {
    for (const match of [...parts[i].matchAll(/\[([^\]\n]*)\]\(#session:([A-Za-z0-9_.~-]+)\)/g)]) {
        if (++count > 3)
            throw new ApiError('最多引用三個對話');
        const row = await record(context, match[2]), view = await detail(context, row), body = view.context.messages.map(m => m.role + ': ' + m.content.filter(b => b.type === 'text').map(b => b.text).join('\n')).join('\n\n').slice(0, 12000);
        parts[i] = parts[i].replace(match[0], `<session-reference title="${escapeHtml(match[1])}" id="${escapeHtml(row.id)}" path="" messages="${view.context.messages.length}">\n${body.replaceAll('</session-reference>', '&lt;/session-reference&gt;')}\n</session-reference>`);
    }
} return parts.join(''); }
async function prompt(context: WorkspaceContext, row: Row, command: Row) {
    writable(row);
    if (/^\/(fork|clone|edit|side)(?:\s|$)/i.test(String(command.message ?? '').trim()))
        throw new ApiError('分支、編輯重送、複製對話及側邊對話停用', 403);
    if (command.toolNames || command.provider || command.modelId || command.thinkingLevel)
        throw new ApiError('模型與工具配置由平台代理人管理', 403);
    if (command.streamingBehavior) {
        if (command.images?.length)
            throw new ApiError('執行中補充訊息請先上傳圖片並引用檔案');
        return controlRun(context, row, command.streamingBehavior === 'followUp' ? 'follow-up' : 'steer', command.message);
    }
    const ownedFiles = await files(context), refs: Row[] = [];
    let text = String(command.message ?? '');
    for (const match of text.matchAll(/(?:^|\s)@(?:"([^"]+)"|([^\s]+))/g)) {
        const path = (match[1] ?? match[2]).replace(/^\/workspace\//, ''), found = ownedFiles.find(file => (file.relativePath ?? file.originalName) === path);
        if (found?.fileRef && !refs.some(ref => ref.relativePath === found.fileRef.relativePath))
            refs.push(found.fileRef);
    }
    for (const image of command.images ?? []) {
        const data = image.data ?? image.source?.data, mime = image.mimeType ?? image.source?.media_type;
        if (typeof data !== 'string' || !/^image\/(png|jpeg|webp|gif)$/.test(mime))
            throw new ApiError('Unsupported image attachment');
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0)), name = 'pasted-' + crypto.randomUUID() + '.' + (mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1]), form = new FormData();
        form.append('file', new File([bytes], name, { type: mime }));
        const result = await requestJson(context, '/api/files/upload', { method: 'POST', body: form });
        if (result.fileRef)
            refs.push(result.fileRef);
    }
    text = await references(text, context);
    if (!text.trim() && !refs.length)
        throw new ApiError('Message is empty');
    await startRun(await targetContext(context, row), row, text || '請閱讀附加檔案。', refs);
    return {};
}
async function dispatchNative(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const context = { ...workspaceContext() }, url = new URL(String(input), location.origin), path = url.pathname.replace(/^\/pi-native-api/, '/api'), method = init.method ?? 'GET', body = typeof init.body === 'string' ? JSON.parse(init.body || '{}') : {};
    const parts = path.split('/').filter(Boolean);
    try {
        if (path === '/api/sessions/ui-state') {
            const value = await ui(context, method === 'POST' ? body : undefined);
            return json({ state: value.state });
        }
        if (path === '/api/sessions' || path === '/api/agent/running') {
            const rows = await catalog(context), saved = metadata.get(context.userId + ':' + context.agentId);
            return json({ sessions: rows, sessionListVersion: JSON.stringify(rows.map((row: Row) => [row.id, row.modified, row.name, row.firstMessage])), runningSessionIds: await runningSessions(context, rows), sessionUiStateRevision: saved?.state.revision ?? 0, ...(path === '/api/agent/running' ? { sessionUiState: saved?.state } : {}), serverNow: Date.now(), completionNotificationSuppressedSessionIds: [] });
        }
        if (path === '/api/sessions/search') {
            const query = (url.searchParams.get('q') ?? '').toLocaleLowerCase(), rows = await catalog(context), results = [];
            for (const row of rows.slice(0, 100)) {
                const view = await detail(context, row);
                for (let i = 0; i < view.context.messages.length; i++) {
                    const text = view.context.messages[i].content.filter(b => b.type === 'text').map(b => String(b.text)).join('\n'), index = text.toLocaleLowerCase().indexOf(query);
                    if (index >= 0) {
                        results.push({ session: row, entryId: view.context.entryIds[i], blockIndex: 0, snippet: text.slice(Math.max(0, index - 50), index + 160), matchStart: Math.min(50, index), matchEnd: Math.min(50, index) + query.length });
                        break;
                    }
                }
                if (results.length >= 50)
                    break;
            }
            return json({ results, partial: rows.length > 100 });
        }
        if (path === '/api/sessions/stats') {
            const values: Row = {};
            for (const id of body.ids ?? []) {
                const row = await record(context, id);
                values[id] = (await detail(context, row)).stats;
            }
            return json({ stats: values });
        }
        if (path === '/api/sessions/delete') {
            const pending = [], deleted = [], running = [];
            for (const id of body.ids ?? []) {
                if (activeRun(context.userId, id)) {
                    running.push(id);
                    continue;
                }
                const result = await platformFetch('/pi-native-api/sessions/' + encodeURIComponent(id), { method: 'DELETE' });
                if (result.status === 202)
                    pending.push(id);
                else if (result.ok)
                    deleted.push(id);
            }
            return json({ deleted, running, pending, ...(pending.length ? { error: '遠端清理仍在進行中' } : {}) });
        }
        if (parts[1] === 'sessions' && parts[2]) {
            const row = await record(context, decodeURIComponent(parts[2])), suffix = parts.slice(3).join('/');
            if (!suffix && method === 'PATCH') {
                writable(row);
                await ui(context, { name: { id: row.id, value: body.name } });
                return json({ ok: true });
            }
            if (!suffix && method === 'DELETE') {
                writable(row);
                const rows: Row[] = (await requestJson(context, '/api/sessions')).map((raw: Row) => sessionRow(raw)), family = new Set<string>([row.id]);
                let changed = true;
                while (changed) {
                    changed = false;
                    for (const member of rows) if (member.platformParentId && family.has(member.platformParentId) && !family.has(member.id)) { family.add(member.id); changed = true; }
                }
                const response = await request(context, '/api/sessions/' + encodeURIComponent(row.platformSessionId), { method: 'DELETE' }), data = await response.json();
                if (response.ok) {
                    for (const id of family) forgetSession(context, id);
                    if (response.status === 202)
                        context.notify('已接受刪除；部分資料仍待清理確認。');
                }
                return json(data, response.status);
            }
            if (suffix === 'fork')
                throw new ApiError('分支與側邊對話停用', 403);
            if (suffix === 'state') {
                const value = await state(context, row); return json({ running: value.isRunning, state: value });
            }
            if (suffix === 'export') {
                const view = await detail(context, row), text = view.context.messages.map(m => m.role + '\n' + m.content.filter(b => b.type === 'text' || b.type === 'thinking').map(b => b.text ?? b.thinking).join('\n')).join('\n\n');
                return new Response('<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><title>對話記錄</title><pre style="white-space:pre-wrap">' + escapeHtml(text) + '</pre>', { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
            }
            if (!suffix && new URLSearchParams(location.search).get('session') === row.id) context.selected?.(row);
            const view = await detail(context, row);
            return json(suffix === 'context' ? view.context : view);
        }
        if (path === '/api/agent/new') {
            if (body.provider || body.modelId || body.toolNames || body.thinkingLevel)
                throw new ApiError('代理人配置由平台管理', 403);
            const created = await requestJson(context, '/api/sessions', { method: 'POST', body: JSON.stringify({ agentId: context.agentId }) }), row = sessionRow({ ...created, agentId: context.agentId, mode: 'direct' });
            context.selected?.(row);
            if (body.type === 'prompt')
                await prompt(context, row, body);
            return json({ sessionId: row.id, model: model(context), thinkingLevel: context.agent.thinkingLevel ?? 'off' });
        }
        if (parts[1] === 'agent' && parts[2]) {
            const row = await record(context, decodeURIComponent(parts[2]));
            if (parts[3] === 'lease')
                return json({ running: (await state(context, row)).isRunning, awaitingInput: false, subagentsActive: false });
            if (method === 'GET')
                { const value = await state(context, row); return json({ running: value.isRunning, state: value }); }
            let data: unknown;
            switch (body.type) {
                case 'prompt':
                    data = await prompt(context, row, body);
                    break;
                case 'abort':
                case 'abort_compaction':
                    data = await controlRun(context, row, 'abort');
                    break;
                case 'steer':
                case 'follow_up':
                    if (body.images?.length)
                        throw new ApiError('執行中圖片請先上傳為檔案');
                    data = await controlRun(context, row, body.type === 'steer' ? 'steer' : 'follow-up', body.message);
                    break;
                case 'compact':
                    writable(row);
                    await startRun(context, row, body.customInstructions ?? '', [], 'compaction');
                    await waitForRun(context, row.id);
                    data = {};
                    break;
                case 'get_state':
                    data = await state(context, row);
                    break;
                case 'get_commands':
                    data = { commands: [...(await requestJson(context, '/api/agents/' + encodeURIComponent(row.platformAgentId) + '/prompts')).map((c: Row) => ({ ...c, source: 'prompt' })), ...(await requestJson(context, '/api/agents/' + encodeURIComponent(row.platformAgentId) + '/skills')).map((c: Row) => ({ ...c, name: 'skill:' + c.name, source: 'skill' }))] };
                    break;
                case 'get_tools':
                    data = (await runtimeSnapshot(context, row)).capabilities?.tools ?? [];
                    break;
                case 'get_session_stats':
                    data = (await detail(context, row)).stats;
                    break;
                case 'get_last_assistant_text': {
                    const view = await detail(context, row), message = view.context.messages.filter(m => m.role === 'assistant').at(-1);
                    data = { text: message?.content.filter(b => b.type === 'text').map(b => b.text).join('\n') ?? '' };
                    break;
                }
                case 'set_session_name':
                    writable(row);
                    await ui(context, { name: { id: row.id, value: body.name } });
                    data = {};
                    break;
                default: throw new ApiError('此操作未由平台代理人開放', 403, 'CAPABILITY_UNAVAILABLE');
            }
            return json({ success: true, data });
        }
        if (path === '/api/home')
            return json({ home: '/workspace' });
        if (path === '/api/default-cwd')
            return json({ cwd: '/workspace' });
        if (path === '/api/cwd/validate') {
            filePath(body.cwd ?? '/workspace', true);
            return json({ valid: true, cwd: '/workspace', exists: true });
        }
        if (path === '/api/cwd/browse')
            return json({ path: '/workspace', directories: [], parent: null });
        if (path === '/api/project-trust')
            return json({ trusted: true, needsTrust: false, cwd: '/workspace', servers: [] });
        if (path === '/api/open-in-explorer')
            return json({ available: false });
        if (path === '/api/worktrees')
            return json({ available: false, isGitRepo: false, worktrees: [] });
        if (path === '/api/git/status')
            return json({ available: false, isGitRepo: false, files: [] });
        if (path === '/api/subagents/settings')
            return json({ enabled: false });
        if (path === '/api/models') {
            const value = model(context);
            return json({ models: value ? [value] : [], modelList: value ? [value] : [], defaultModel: value ? { provider: value.provider, modelId: value.id } : null, modelNames: value ? { [value.provider + ':' + value.id]: value.name } : {}, thinkingLevels: {}, scopeWarnings: [] });
        }
        if (path === '/api/skills')
            return json({ skills: await requestJson(context, '/api/agents/' + encodeURIComponent(context.agentId) + '/skills') });
        if (path === '/api/file-index') {
            const paths = (await files(context)).map(file => '/workspace/' + (file.relativePath ?? file.originalName)), query = (url.searchParams.get('q') ?? '').toLocaleLowerCase();
            return json({ files: paths, truncated: false, matches: paths.filter(p => p.toLocaleLowerCase().includes(query)).slice(0, 100).map(path => ({ path, name: path.split('/').at(-1), relativePath: path.slice(11), isDir: false })) });
        }
        if (parts[1] === 'files') {
            const virtual = '/' + parts.slice(2).map(decodeURIComponent).join('/'), relative = filePath(virtual, true), type = url.searchParams.get('type') ?? 'read';
            if (type === 'list') {
                const data = await requestJson(context, '/api/files/directory?path=' + encodeURIComponent(relative));
                return json({ entries: data.entries.map((e: Row) => ({ ...e, isDir: e.isDirectory, mtime: new Date(e.modifiedAt).toISOString() })) });
            }
            if (type === 'upload-check') {
                const values = await files(context);
                return json({ conflicts: (body.paths ?? body.fileNames ?? []).filter((name: string) => values.some(file => (file.relativePath ?? file.originalName) === (relative ? relative + '/' : '') + name)), nonReplaceable: [] });
            }
            if (type === 'mkdir') {
                const name = String(body.name ?? '');
                filePath(virtual + '/' + name);
                await requestJson(context, '/api/files/directories', { method: 'POST', body: JSON.stringify({ relativePath: (relative ? relative + '/' : '') + name }) });
                return json({ path: virtual + '/' + name });
            }
            if (type === 'delete') {
                if (!relative)
                    throw new ApiError('Cannot delete the user root', 403);
                return request(context, '/api/files/path/' + encodedPath(relative) + '?recursive=true', { method: 'DELETE' });
            }
            if (type === 'move') {
                const source = filePath(body.source ?? virtual), destination = filePath(body.destination ?? '/workspace', true), target = (destination ? destination + '/' : '') + String(body.name ?? source.split('/').at(-1));
                filePath('/workspace/' + target);
                await requestJson(context, '/api/files/move', { method: 'POST', body: JSON.stringify({ source, destination: target }) });
                return json({ path: '/workspace/' + target });
            }
            if (type === 'allow-link')
                throw new ApiError('User files cannot reference other roots', 403);
            const meta = (await files(context)).find(file => (file.relativePath ?? file.originalName) === relative);
            if (!meta)
                throw new ApiError('File unavailable', 404);
            const base = { size: meta.sizeBytes, mtime: new Date(meta.uploadedAt).toISOString(), mimeType: meta.mimeType };
            if (type === 'meta')
                return json({ ...base, isDirectory: false });
            const response = await readFile(context, relative);
            if (type === 'download' || type === 'preview')
                return response;
            const bytes = await response.arrayBuffer(), binary = !meta.mimeType?.startsWith('text/') && !/\.(md|json|jsonl|csv|tsv|js|ts|tsx|jsx|py|yaml|yml|html|css|svg|log|xml)$/i.test(relative), offset = Number(url.searchParams.get('offset') ?? 0);
            if (!Number.isSafeInteger(offset) || offset < 0)
                throw new ApiError('Invalid offset');
            const data = new Uint8Array(bytes);
            if (offset > data.length)
                throw new ApiError('Invalid offset');
            let end = Math.min(data.length, offset + 200000);
            while (end < data.length && end > offset && (data[end] & 0xc0) === 0x80)
                end--;
            const content = new TextDecoder().decode(data.subarray(offset, end)), extension = relative.split('.').at(-1)?.toLowerCase(), language = extension === 'md' ? 'markdown' : extension === 'htm' || extension === 'html' ? 'html' : extension;
            return json({ ...base, binary, content: binary ? '' : content, language, truncated: !binary && end < data.length, nextOffset: end });
        }
        throw new ApiError('此工作區能力尚未由部署開放', 501, 'CAPABILITY_UNAVAILABLE');
    }
    catch (error) {
        const value = error instanceof ApiError ? error : new ApiError(error instanceof Error ? error.message : String(error), 500);
        const uncertain = (value.status >= 500 || value.code === 'RUN_ALREADY_EXISTS') && parts[1] === 'agent' && !!activeRun(context.userId, decodeURIComponent(parts[2] ?? ''));
        const rejectedPrompt = body.type === 'prompt' && !uncertain;
        const response = json({ error: value.message, code: uncertain ? 'RUN_OUTCOME_UNKNOWN' : rejectedPrompt ? 'prompt_rejected' : value.code ?? 'prompt_rejected',
            ...(rejectedPrompt && value.code ? { platformCode: value.code } : {}), ...(uncertain ? {} : { accepted: false }), reason: 'request-denied' }, value.status);
        if (value.status === 429 && value.retryAfter) response.headers.set('Retry-After', value.retryAfter);
        return response;
    }
}
export async function uploadNativeFiles(target: string, items: Row[], strategy: string, onProgress?: (value: number) => void) { const context = { ...workspaceContext() };
    const directory = filePath(target, true), owned = await files(context), conflicts = items.filter(item => owned.some(file => (file.relativePath ?? file.originalName) === (directory ? directory + '/' : '') + (item.path ?? item.file.name))).map(item => item.path ?? item.file.name); if (conflicts.length && strategy === 'error')
    return { status: 409, data: { conflicts, nonReplaceable: [] } }; const uploaded: string[] = [], skipped: string[] = [], errors: Row[] = []; for (const item of items) {
    const name = item.path ?? item.file.name, relative = (directory ? directory + '/' : '') + name;
    filePath('/workspace/' + relative);
    if (conflicts.includes(name) && strategy === 'skip') {
        skipped.push(name);
        continue;
    }
    const form = new FormData();
    form.append('file', item.file, item.file.name);
    form.append('relativePath', relative);
    if (strategy === 'overwrite')
        form.append('overwrite', 'true');
    try {
        await requestJson(context, '/api/files/upload', { method: 'POST', body: form });
        uploaded.push(name);
    }
    catch (error) {
        errors.push({ name, error: String(error) });
    }
    onProgress?.(100 * (uploaded.length + skipped.length + errors.length) / items.length);
} return { status: 200, data: { uploaded, skipped, errors } }; }
export async function downloadNative(url: string, filename?: string, inline = false) {
    const tab = inline ? window.open('about:blank', '_blank') : null;
    if (tab)
        tab.opener = null;
    try {
        const response = await platformFetch(url);
        if (!response.ok)
            throw Error((await response.json()).error);
        const blob = URL.createObjectURL(await response.blob());
        if (tab)
            tab.location.href = blob;
        else {
            const link = document.createElement('a');
            link.href = blob;
            link.download = filename ?? (inline ? 'conversation.html' : 'download');
            link.click();
        }
        setTimeout(() => URL.revokeObjectURL(blob), 60000);
    }
    catch (error) {
        tab?.close();
        workspaceContext().notify(error instanceof Error ? error.message : String(error));
    }
}
export class PlatformEventSource extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    CONNECTING = 0;
    OPEN = 1;
    CLOSED = 2;
    readyState = 0;
    withCredentials = false;
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    private unsubscribe?: () => void;
    private timer?: ReturnType<typeof setInterval>;
    readonly url: string;
    constructor(url: string | URL) { super(); this.url = String(url); const context = { ...workspaceContext() }; setTimeout(() => void this.open(context), 0); }
    private send(value: Row, type = 'message') { if (this.readyState !== 1)
        return; const event = new MessageEvent(type, { data: JSON.stringify(value) }); if (type === 'message')
        this.onmessage?.(event); this.dispatchEvent(event); }
    private async open(context: WorkspaceContext) { try {
        if (this.readyState === 2)
            return;
        this.readyState = 1;
        const event = new Event('open');
        this.onopen?.(event);
        this.dispatchEvent(event);
        const url = new URL(this.url, location.origin), match = url.pathname.match(/\/agent\/([^/]+)\/events/);
        if (match) {
            const row = await record(context, decodeURIComponent(match[1]));
            if (Number(this.readyState) === 2)
                return;
            this.unsubscribe = subscribeRun(context, row, value => this.send(value));
            this.timer = setInterval(() => this.send({ type: 'heartbeat' }), 10000);
        }
        else {
            url.searchParams.set('type', 'meta');
            let fingerprint = '';
            const refresh = async (first = false) => { const response = await platformFetch(url); if (!response.ok)
                return; const data = await response.json(), next = JSON.stringify([data.size, data.mtime]); this.send(data, first ? 'connected' : fingerprint === next ? 'ping' : 'change'); fingerprint = next; };
            await refresh(true);
            if (Number(this.readyState) !== 2)
                this.timer = setInterval(() => void refresh(), 10000);
        }
    }
    catch {
        this.readyState = 2;
        const event = new Event('error');
        this.onerror?.(event);
        this.dispatchEvent(event);
    } }
    close() { this.readyState = 2; this.unsubscribe?.(); clearInterval(this.timer); }
}
export async function platformFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> { const owner = workspaceContext().userId, response = await dispatchNative(input, init); const check = () => { if (workspaceContext().userId !== owner || init.signal?.aborted)
    throw new DOMException("Workspace changed", "AbortError"); }; check(); const read = response.json.bind(response); response.json = async () => { const data = await read(); check(); return data; }; return response; }
