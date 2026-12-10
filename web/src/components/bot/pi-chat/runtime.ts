import { useSyncExternalStore } from 'react';
import { openMessageStream } from '../../../lib/message-stream';
import { getStorage, STORAGE_KEYS } from '../../../lib/storage';
import { parseExecutionBudgets, type ClientExecutionBudgets } from '../../../lib/api';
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
    retryDelay?: number;
    streamError?: string;
    budgets?: ClientExecutionBudgets;
    ended?: boolean;
    journalKey: string;
}
const runs = new Map<string, Run>(), subscribers = new Map<string, Set<Listener>>();
const key = (user: string, id: string) => user + ':' + id;
const journalKey = (user: string, id: string) => 'pi-chat:run:' + user + ':' + id;
const controlNames = ['prompt', 'abort', 'steer', 'followUp', 'compact'] as const;
type Controls = Record<typeof controlNames[number], boolean>;
const unavailable: Controls = { prompt: false, abort: false, steer: false, followUp: false, compact: false };
const newSessionControls = { ...unavailable, prompt: true };
const statuses = new Map<string, { state: string; id: string; controls: Controls }>();
const statusListeners = new Set<() => void>();
export function subscribeRuntimeStatus(listener: () => void) { statusListeners.add(listener); return () => { statusListeners.delete(listener); }; }
export function runtimeStatus(user: string, id: string | null) { return id ? statuses.get(key(user, id)) ?? null : null; }
export function useSessionControls(id?: string) {
    const user = workspaceContext().userId;
    return useSyncExternalStore(subscribeRuntimeStatus, () => id ? runtimeStatus(user, id)?.controls ?? unavailable : newSessionControls);
}
export function updateRuntimeStatus(context: WorkspaceContext, record: Row, snapshot: Row) {
    const statusKey = key(context.userId, record.id), previous = statuses.get(statusKey);
    if (previous && previous.state === snapshot.state && controlNames.every(name => previous.controls[name] === (snapshot.controls?.[name] === true))) return;
    const controls = { ...unavailable };
    for (const name of controlNames) controls[name] = snapshot.controls?.[name] === true;
    statuses.set(statusKey, { state: snapshot.state, id: record.id, controls });
    if (statuses.size > 256) statuses.delete(statuses.keys().next().value!);
    for (const listener of statusListeners) listener();
}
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
            // A standard Card may emit text_delta without Pi's preceding text_start.
            if (type.endsWith('_delta')) emit(run, { type: 'message_update', message: structuredClone(msg),
                assistantMessageEvent: { type: `${kind}_start`, contentIndex: index, partial: structuredClone(msg) } });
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
        const files = Array.isArray(event.fileArtifacts) ? event.fileArtifacts.map(card => ({ type: 'fileArtifact', card })) : [];
        emit(run, { type: 'message_end', message: { role: 'toolResult', toolCallId: event.toolCallId, toolName: event.toolName, content: [...content, ...cards, ...files], isError: event.isError === true, timestamp: Date.now() } });
    }
    else if (type.startsWith('compaction_'))
        emit(run, event);
    else if (type === 'model_retry')
        emit(run, { type: 'auto_retry_start', attempt: event.attempt, maxAttempts: event.maxAttempts, errorMessage: event.message, delayMs: event.delayMs });
    else if (type === 'model_retry_end')
        emit(run, { type: 'auto_retry_end', success: event.success, finalError: event.finalError });
    else if (type === 'error' && event.code !== 'STOP_UNCONFIRMED'
        && event.stopConfirmed !== false && event.recoverable !== true) {
        const detail = event.message ?? event.errorMessage;
        if (typeof detail === 'string') run.streamError = detail;
    }
}
function retireRun(run: Run) {
    run.ended = true;
    clearTimeout(run.timer);
    const name = key(run.context.userId, run.record.id);
    if (runs.get(name) === run) runs.delete(name);
    // Another tab may already have journaled a newer Run for this Session.
    if (savedRunId(run.context, run.record) === run.runId) localStorage.removeItem(run.journalKey);
}
function settleRun(run: Run, data: Row) {
    if (run.ended) return;
    retireRun(run);
    run.status = data.status;
    endMessage(run);
    if (data.status === 'error' && data.errorCode !== 'CANCELLED')
        emit(run, { type: 'prompt_error', errorMessage: data.errorMessage ?? run.streamError ?? data.errorCode ?? 'Agent failed' });
    const aborted = data.errorCode === 'CANCELLED';
    emit(run, { type: 'agent_end' });
    emit(run, { type: 'prompt_done', aborted });
    emit(run, { type: 'agent_settled', aborted });
}
const runtimePath = (record: Row) => `/api/sessions/${encodeURIComponent(record.platformSessionId)}/runtime?agentId=${encodeURIComponent(record.platformAgentId)}`;
async function readBudgets(token?: string) {
    const policy = await coreJson('/api/runtime-policy', { signal: AbortSignal.timeout(5000) }, token);
    return parseExecutionBudgets(policy.client);
}
async function finishFromStatus(run: Run) {
    if (run.ended || run.polling)
        return;
    clearTimeout(run.timer);
    run.polling = true;
    try {
        const budgets = run.budgets ??= await readBudgets(run.token);
        if (run.ended) return;
        const response = await core(`/api/sessions/${encodeURIComponent(run.record.platformSessionId)}/runs/${encodeURIComponent(run.runId)}?agentId=${encodeURIComponent(run.record.platformAgentId)}`, { cache: 'no-store', signal: AbortSignal.timeout(budgets.controlTimeoutMs) }, run.token);
        if (run.ended)
            return;
        if (response.status === 404) {
            const snapshotResponse = await core(runtimePath(run.record), { cache: 'no-store', signal: AbortSignal.timeout(budgets.controlTimeoutMs) }, run.token);
            const snapshot = snapshotResponse.ok ? await snapshotResponse.json() : null;
            if (run.ended) return;
            const owned = snapshot?.sessionId === run.record.platformSessionId && snapshot?.agentId === run.record.platformAgentId;
            const idle = owned && snapshot.state === 'idle' && snapshot.activeRun === null;
            const replaced = owned && ['running', 'cancelling'].includes(snapshot.state) && typeof snapshot.activeRun?.runId === 'string' && snapshot.activeRun.runId !== run.runId;
            if (idle || replaced || [401, 403, 404, 410].includes(snapshotResponse.status)) {
                const reason = idle ? '已確認此對話目前閒置，但查不到上一筆執行結果。'
                    : replaced ? '此對話已有另一筆工作，查不到上一筆執行結果。' : '此對話已不存在或目前無法存取，無法確認執行結果。';
                settleRun(run, { status: 'error', errorMessage: idle ? run.streamError ?? reason : reason });
                if (workspaceContext().userId === run.context.userId) {
                    run.context.notify(reason);
                    if (replaced) observeRun(run.context, run.record, snapshot);
                }
                return;
            }
        }
        if (!response.ok) throw new ApiError('Run state unavailable', response.status);
        const data = await response.json();
        if (run.ended) return;
        if (['done', 'error'].includes(data.status)) return settleRun(run, data);
        if (!['running', 'cancelling'].includes(data.status)) throw Error('Unconfirmed Run state');
        run.status = data.status;
        run.retryDelay = 2000;
    }
    catch {
        run.status = 'unknown';
        run.retryDelay = Math.min((run.retryDelay ?? 1000) * 2, 30000);
    }
    finally {
        run.polling = false;
        if (!run.ended) run.timer = setTimeout(() => void finishFromStatus(run), run.retryDelay);
    }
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
export async function runtimeSnapshot(context: WorkspaceContext, record: Row, signal?: AbortSignal) {
    const value = await coreJson(runtimePath(record), { signal }, context.token).catch(error => {
        if (error instanceof ApiError && [401, 403, 404, 410].includes(error.status)) throw error;
        return { state: 'unknown', availability: 'unavailable', controls: {}, capabilities: { resolved: false, tools: [] }, queues: { supported: false } };
    });
    if (workspaceContext().userId !== context.userId) throw new DOMException('Workspace changed', 'AbortError');
    observeRun(context, record, value);
    updateRuntimeStatus(context, record, value);
    return value;
}
function savedRunId(context: WorkspaceContext, record: Row): string | undefined {
    const storageKey = journalKey(context.userId, record.id), raw = localStorage.getItem(storageKey);
    if (raw === null) return;
    try {
        const saved = JSON.parse(raw);
        if (typeof saved?.runId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(saved.runId)
            && saved.sessionId === record.platformSessionId && saved.agentId === record.platformAgentId) return saved.runId;
    } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    if (localStorage.getItem(storageKey) === raw) localStorage.removeItem(storageKey);
    if (workspaceContext().userId === context.userId) context.notify('本機執行紀錄無效，請以此對話的伺服器狀態為準。');
}
export function restoreRun(context: WorkspaceContext, record: Row) {
    const name = key(context.userId, record.id);
    let run = runs.get(name);
    if (run)
        return run;
    const runId = savedRunId(context, record);
    if (runId) {
        run = { record, context, runId, token: context.token || getStorage(STORAGE_KEYS.memberToken), status: 'unknown', abort: new AbortController(), listeners: new Set(), message: null, blocks: new Map(), journalKey: journalKey(context.userId, record.id) };
        runs.set(name, run);
        void finishFromStatus(run);
    }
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
    const run = restoreRun(context, record);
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
    const budgets = await readBudgets(context.token);
    if (workspaceContext().userId !== context.userId)
        throw new DOMException('Workspace changed', 'AbortError');
    if (runs.has(name) || localStorage.getItem(journalKey(context.userId, record.id)))
        throw new ApiError('Existing Run is active or awaiting confirmation', 409, 'SESSION_BUSY');
    const run: Run = { record, context, budgets, token: context.token || getStorage(STORAGE_KEYS.memberToken) || getStorage(STORAGE_KEYS.apiKey, 'dev-key'), runId: crypto.randomUUID(), status: 'running', abort: new AbortController(), listeners: new Set(), message: null, blocks: new Map(), journalKey: journalKey(context.userId, record.id) };
    runs.set(name, run);
    localStorage.setItem(run.journalKey, JSON.stringify({ runId: run.runId, agentId: record.platformAgentId, sessionId: record.platformSessionId }));
    try {
        const payload = { sessionId: record.platformSessionId, agentId: record.platformAgentId, runId: run.runId, ...(kind === 'compaction' ? { customInstructions: text || undefined } : { message: text, fileRefs: refs.length ? refs : undefined }) };
        const response = await openMessageStream('/api/orchestration/api/messages/' + (kind === 'compaction' ? 'compact' : 'send'), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + run.token }, body: JSON.stringify(payload), signal: run.abort.signal });
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            if (data.code !== 'RUN_ALREADY_EXISTS' && (response.status < 500 || data.phase === 'admission')) {
                retireRun(run);
            }
            throw new ApiError(data.error ?? 'Agent refused request', response.status, data.code);
        }
        emit(run, { type: 'agent_start' });
        // An idle snapshot cannot tell us which controls this active Run supports.
        void coreJson(runtimePath(record), { signal: AbortSignal.timeout(budgets.controlTimeoutMs) }, run.token).then(snapshot => {
            if (runs.get(name) === run && workspaceContext().userId === context.userId) updateRuntimeStatus(context, record, snapshot);
        }).catch(() => {});
        void pump(run, response, budgets.controlTimeoutMs);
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
    const intendedRun = activeRun(context.userId, record.id);
    const budgets = intendedRun?.budgets ?? await readBudgets(context.token);
    const snapshot = await runtimeSnapshot(context, record, AbortSignal.timeout(budgets.controlTimeoutMs));
    const run = runs.get(key(context.userId, record.id));
    const allowed = action === 'follow-up' ? 'followUp' : action;
    if (!snapshot.controls?.[allowed]) throw new ApiError('目前執行狀態不允許此操作', 409, 'RUN_NOT_ACTIVE');
    if (!run)
        throw new ApiError('No confirmed active Run', 409);
    if ((intendedRun && intendedRun !== run) || snapshot.activeRun?.runId !== run.runId)
        throw new ApiError('執行狀態已變更，請等待重新確認。', 409, 'RUN_NOT_ACTIVE');
    const response = await core('/api/messages/' + action, { method: 'POST', signal: AbortSignal.timeout(action === 'abort' ? budgets.abortTimeoutMs : budgets.controlTimeoutMs), body: JSON.stringify({ sessionId: record.platformSessionId, agentId: record.platformAgentId, runId: run.runId, message: text, text, reason: 'user_abort' }) }, run.token);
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
