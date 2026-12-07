import { openMessageStream } from '../../../lib/message-stream';
import { getStorage, STORAGE_KEYS } from '../../../lib/storage';
import { core, coreJson, ApiError, workspaceContext, type Row, type WorkspaceContext } from './context';
type Listener = (event: Row) => void;
interface Run {
    record: Row;
    context: WorkspaceContext;
    token: string;
    runId: string;
    status: string;
    abort: AbortController;
    listeners: Set<Listener>;
    message: Row | null;
    blocks: Map<string, number>;
    timer?: ReturnType<typeof setTimeout>;
    polling?: boolean;
    ended?: boolean;
    journalKey: string;
}
const runs = new Map<string, Run>(), subscribers = new Map<string, Set<Listener>>();
const key = (user: string, id: string) => user + ':' + id;
const journalKey = (user: string, id: string) => 'pi-chat:run:' + user + ':' + id;
const statuses = new Map<string, { state: string; id: string }>();
const statusListeners = new Set<() => void>();
export function subscribeRuntimeStatus(listener: () => void) { statusListeners.add(listener); return () => { statusListeners.delete(listener); }; }
export function runtimeStatus(user: string, id: string | null) { return id ? statuses.get(key(user, id)) ?? null : null; }
const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
function emit(run: Run, event: Row) { for (const listener of subscribers.get(key(run.context.userId, run.record.id)) ?? [])
    listener(event); }
function message(run: Run) { if (!run.message) {
    run.message = { role: 'assistant', content: [], timestamp: Date.now(), usage: emptyUsage(), provider: run.context.agent.provider ?? '', model: run.context.agent.model ?? '' };
    emit(run, { type: 'message_start', message: structuredClone(run.message) });
} return run.message; }
function endMessage(run: Run) { if (!run.message)
    return; emit(run, { type: 'message_end', message: { ...structuredClone(run.message), stopReason: 'stop' } }); run.message = null; run.blocks.clear(); }
function accept(run: Run, event: Row) {
    const type = String(event.type);
    if (/^(text|thinking)_(start|delta|end)$/.test(type)) {
        const msg = message(run), kind = type.split('_')[0], id = event.blockId ?? kind;
        let index = run.blocks.get(id);
        if (index === undefined) {
            index = Number(msg.content.length);
            run.blocks.set(id, index);
            msg.content.push(kind === 'thinking' ? { type: kind, thinking: '' } : { type: kind, text: '' });
        }
        const field = kind === 'thinking' ? 'thinking' : 'text', block = msg.content[index];
        if (type.endsWith('_delta'))
            block[field] += event.delta ?? '';
        emit(run, { type: 'message_update', message: structuredClone(msg), assistantMessageEvent: { type, contentIndex: index, delta: event.delta ?? '', content: block[field], partial: structuredClone(msg) } });
    }
    else if (type === 'tool_start') {
        const msg = message(run);
        msg.content.push({ type: 'toolCall', toolCallId: event.toolCallId, toolName: event.toolName, input: event.args ?? event.input ?? {} });
        endMessage(run);
        emit(run, { type: 'tool_execution_start', toolCallId: event.toolCallId, toolName: event.toolName, args: event.args ?? event.input ?? {} });
    }
    else if (type === 'tool_progress') {
        emit(run, { type: 'tool_execution_update', toolCallId: event.toolCallId, toolName: event.toolName, args: {}, partialResult: { content: [{ type: 'text', text: event.text ?? '' }] } });
    }
    else if (type === 'tool_end') {
        const content = Array.isArray(event.result) ? event.result : [{ type: 'text', text: String(event.result ?? '') }];
        emit(run, { type: 'tool_execution_end', toolCallId: event.toolCallId, toolName: event.toolName, result: { content, details: event.details }, isError: event.isError === true });
        const cards = Array.isArray(event.presentations) ? event.presentations.slice(0, 8).map(card => ({ type: 'toolPresentation', card })) : [];
        emit(run, { type: 'message_end', message: { role: 'toolResult', toolCallId: event.toolCallId, toolName: event.toolName, content: [...content, ...cards], isError: event.isError === true, timestamp: Date.now() } });
    }
    else if (type.startsWith('compaction_'))
        emit(run, event);
    else if (type === 'model_retry')
        emit(run, { type: 'auto_retry_start', attempt: event.attempt, maxAttempts: event.maxAttempts, errorMessage: event.message, delayMs: event.delayMs });
    else if (type === 'model_retry_end')
        emit(run, { type: 'auto_retry_end', success: event.success, finalError: event.finalError });
    else if (type === 'error')
        emit(run, { type: 'prompt_error', errorMessage: event.message ?? event.errorMessage ?? 'Agent request failed' });
}
async function finishFromStatus(run: Run) {
    if (run.ended || run.polling)
        return;
    clearTimeout(run.timer);
    run.polling = true;
    try {
        const response = await core(`/api/sessions/${encodeURIComponent(run.record.platformSessionId)}/runs/${encodeURIComponent(run.runId)}?agentId=${encodeURIComponent(run.record.platformAgentId)}`, {}, run.token);
        const data = await response.json();
        if (run.ended)
            return;
        if (!response.ok || !['done', 'error'].includes(data.status)) {
            run.status = ['running', 'cancelling'].includes(data.status) ? data.status : 'unknown';
            throw Error('Awaiting confirmed outcome');
        }
        run.ended = true;
        run.status = data.status;
        endMessage(run);
        localStorage.removeItem(run.journalKey);
        runs.delete(key(run.context.userId, run.record.id));
        if (data.status === 'error' && data.errorCode !== 'CANCELLED')
            emit(run, { type: 'prompt_error', errorMessage: data.errorMessage ?? data.errorCode ?? 'Agent failed' });
        emit(run, { type: 'agent_end' });
        emit(run, { type: 'prompt_done', aborted: data.errorCode === 'CANCELLED' });
        emit(run, { type: 'agent_settled', aborted: data.errorCode === 'CANCELLED' });
    }
    catch {
        if (!run.ended)
            run.timer = setTimeout(() => void finishFromStatus(run), 2000);
    }
    finally { run.polling = false; }
}
export function activeRun(user: string, id: string) { return runs.get(key(user, id)); }
/** Adopt only an identity confirmed by the server. Never resubmit its prompt or
 * open a second POST stream; the existing Run status endpoint settles it. */
export function observeRun(context: WorkspaceContext, record: Row, snapshot: Row) {
    let run = restoreRun(context, record);
    if (!run && snapshot.activeRun?.runId && snapshot.state !== 'idle') {
        run = { record, context, runId: snapshot.activeRun.runId, token: context.token || getStorage(STORAGE_KEYS.memberToken), status: snapshot.state,
            abort: new AbortController(), listeners: new Set(), message: null, blocks: new Map(), journalKey: journalKey(context.userId, record.id) };
        runs.set(key(context.userId, record.id), run);
        localStorage.setItem(run.journalKey, JSON.stringify({ runId: run.runId, agentId: record.platformAgentId, sessionId: record.platformSessionId }));
        emit(run, { type: 'agent_start' });
        void finishFromStatus(run);
    }
    return run;
}
export async function runtimeSnapshot(context: WorkspaceContext, record: Row) {
    const value = await coreJson(`/api/sessions/${encodeURIComponent(record.platformSessionId)}/runtime?agentId=${encodeURIComponent(record.platformAgentId)}`, undefined, context.token).catch(error => {
        if (error instanceof ApiError && [401, 403, 404, 410].includes(error.status)) throw error;
        return { state: 'unknown', availability: 'unavailable', controls: {}, capabilities: { resolved: false, tools: [] }, queues: { supported: false } };
    });
    if (workspaceContext().userId !== context.userId) throw new DOMException('Workspace changed', 'AbortError');
    observeRun(context, record, value);
    const statusKey = key(context.userId, record.id);
    if (statuses.get(statusKey)?.state !== value.state) {
        statuses.set(statusKey, { state: value.state, id: record.id });
        if (statuses.size > 256) statuses.delete(statuses.keys().next().value!);
        for (const listener of statusListeners) listener();
    }
    return value;
}
export function restoreRun(context: WorkspaceContext, record: Row) {
    const name = key(context.userId, record.id);
    let run = runs.get(name);
    if (run)
        return run;
    try {
        const saved = JSON.parse(localStorage.getItem(journalKey(context.userId, record.id)) ?? 'null');
        if (saved?.runId) {
            run = { record, context, runId: saved.runId, token: context.token || getStorage(STORAGE_KEYS.memberToken), status: 'unknown', abort: new AbortController(), listeners: new Set(), message: null, blocks: new Map(), journalKey: journalKey(context.userId, record.id) };
            runs.set(name, run);
            void finishFromStatus(run);
        }
    }
    catch { }
    return run;
}
export async function waitForRun(context: WorkspaceContext, id: string) { const deadline = Date.now() + 10 * 60 * 1000; while (activeRun(context.userId, id)) {
    if (Date.now() > deadline)
        throw new ApiError('Run outcome remains unconfirmed', 503, 'RUN_OUTCOME_UNKNOWN');
    await new Promise(resolve => setTimeout(resolve, 100));
} }
export function subscribeRun(context: WorkspaceContext, record: Row, listener: Listener) {
    const name = key(context.userId, record.id), group = subscribers.get(name) ?? new Set();
    subscribers.set(name, group);
    group.add(listener);
    let run = runs.get(name);
    if (!run) {
        try {
            const saved = JSON.parse(localStorage.getItem(journalKey(context.userId, record.id)) ?? 'null');
            if (saved?.runId) {
                run = { record, context, runId: saved.runId, token: context.token || getStorage(STORAGE_KEYS.memberToken), status: 'unknown', abort: new AbortController(), listeners: new Set(), message: null, blocks: new Map(), journalKey: journalKey(context.userId, record.id) };
                runs.set(name, run);
                void finishFromStatus(run);
            }
        }
        catch { }
    }
    listener({ type: 'connected', isStreaming: !!run, pendingExtensionUiIds: [] });
    if (run?.message)
        listener({ type: 'message_start', message: structuredClone(run.message) });
    return () => { group.delete(listener); if (!group.size)
        subscribers.delete(name); };
}
export async function startRun(context: WorkspaceContext, record: Row, text: string, refs: Row[], kind: 'prompt' | 'compaction' = 'prompt') {
    if (record.platformReadOnly)
        throw new ApiError('Delegated sessions are read-only', 403);
    const name = key(context.userId, record.id);
    if (runs.has(name) || localStorage.getItem(journalKey(context.userId, record.id)))
        throw new ApiError('Existing Run is active or awaiting confirmation', 409, 'SESSION_BUSY');
    const snapshot = await runtimeSnapshot(context, record);
    if (!snapshot.controls?.[kind === 'compaction' ? 'compact' : 'prompt'])
        throw new ApiError(snapshot.state === 'unknown' ? '執行狀態尚未確認，請稍後再試。' : '此對話已有工作執行中。', 409, 'SESSION_BUSY');
    const policy = await coreJson('/api/runtime-policy', undefined, context.token);
    if (workspaceContext().userId !== context.userId)
        throw new DOMException('Workspace changed', 'AbortError');
    if (runs.has(name) || localStorage.getItem(journalKey(context.userId, record.id)))
        throw new ApiError('Existing Run is active or awaiting confirmation', 409, 'SESSION_BUSY');
    const run: Run = { record, context, token: context.token || getStorage(STORAGE_KEYS.memberToken) || getStorage(STORAGE_KEYS.apiKey, 'dev-key'), runId: crypto.randomUUID(), status: 'running', abort: new AbortController(), listeners: new Set(), message: null, blocks: new Map(), journalKey: journalKey(context.userId, record.id) };
    runs.set(name, run);
    localStorage.setItem(run.journalKey, JSON.stringify({ runId: run.runId, agentId: record.platformAgentId, sessionId: record.platformSessionId }));
    emit(run, { type: 'agent_start' });
    try {
        const payload = { sessionId: record.platformSessionId, agentId: record.platformAgentId, runId: run.runId, ...(kind === 'compaction' ? { customInstructions: text || undefined } : { message: text, fileRefs: refs.length ? refs : undefined }) };
        const response = await openMessageStream('/api/orchestration/api/messages/' + (kind === 'compaction' ? 'compact' : 'send'), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + run.token }, body: JSON.stringify(payload), signal: run.abort.signal });
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            if (response.status < 500) {
                run.ended = true;
                runs.delete(name);
                localStorage.removeItem(run.journalKey);
                emit(run, { type: 'agent_end' });
                emit(run, { type: 'prompt_done', aborted: true });
            }
            throw new ApiError(data.error ?? 'Agent refused request', response.status, data.code);
        }
        void pump(run, response, policy.client.controlTimeoutMs);
        return run;
    }
    catch (error) {
        if (!run.ended)
            void finishFromStatus(run);
        throw error;
    }
}
async function pump(run: Run, response: Response, timeout: number) {
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const reset = () => { clearTimeout(watchdog); watchdog = setTimeout(() => run.abort.abort(), timeout); };
    reset();
    try {
        if (!response.body)
            throw Error('Missing event stream');
        const reader = response.body.getReader(), decoder = new TextDecoder();
        let buffer = '';
        while (true) {
            const part = await reader.read();
            if (part.done)
                break;
            reset();
            buffer += decoder.decode(part.value, { stream: true });
            let newline;
            while ((newline = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, newline).trimEnd();
                buffer = buffer.slice(newline + 1);
                if (line.startsWith('data:')) {
                    const event = JSON.parse(line.slice(5));
                    if (event.type !== 'done')
                        accept(run, event);
                }
            }
        }
    }
    catch (error) {
        if (!run.abort.signal.aborted)
            run.context.notify('串流已中斷，正在核對原 Run 狀態；不會重送工作。');
    }
    finally {
        clearTimeout(watchdog);
        void finishFromStatus(run);
    }
}
export async function controlRun(context: WorkspaceContext, record: Row, action: string, text?: string) {
    if (record.platformReadOnly)
        throw new ApiError('Delegated sessions are read-only', 403);
    const snapshot = await runtimeSnapshot(context, record);
    const run = runs.get(key(context.userId, record.id));
    const allowed = action === 'follow-up' ? 'followUp' : action;
    if (!snapshot.controls?.[allowed]) throw new ApiError('目前執行狀態不允許此操作', 409, 'RUN_NOT_ACTIVE');
    if (!run)
        throw new ApiError('No confirmed active Run', 409);
    if (snapshot.activeRun?.runId !== run.runId) throw new ApiError('執行狀態已變更，請等待重新確認。', 409, 'RUN_NOT_ACTIVE');
    const response = await core('/api/messages/' + action, { method: 'POST', body: JSON.stringify({ sessionId: record.platformSessionId, agentId: record.platformAgentId, runId: run.runId, message: text, text, reason: 'user_abort' }) }, run.token);
    const data = await response.json();
    if (!response.ok && response.status !== 202)
        throw new ApiError(data.error ?? 'Run control rejected', response.status);
    if (action === 'abort') {
        run.status = 'cancelling';
        if (data.stopped === true)
            run.abort.abort();
        void finishFromStatus(run);
    }
    else {
        context.notify('已受理補充訊息；等待中的訊息會顯示在輸入區，受理不代表已執行。');
        const latest = await runtimeSnapshot(context, record);
        if (latest.queues?.supported) emit(run, { type: 'queue_update', steering: latest.queues.steering, followUp: latest.queues.followUp });
    }
    return data;
}
export function detachRun(context: WorkspaceContext, id: string) { const run = runs.get(key(context.userId, id)); if (run) {
    run.ended = true;
    clearTimeout(run.timer);
    run.abort.abort();
    runs.delete(key(context.userId, id));
} if (statuses.delete(key(context.userId, id))) for (const listener of statusListeners) listener(); localStorage.removeItem(journalKey(context.userId, id)); for (const listener of subscribers.get(key(context.userId, id)) ?? [])
    listener({ type: 'session_ended', sessionId: id }); }
