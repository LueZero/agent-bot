import { getStorage, STORAGE_KEYS } from '../../../lib/storage';
export type Row = Record<string, any>;
export interface WorkspaceContext {
    userId: string;
    agentId: string;
    agent: Row;
    token?: string;
    notify(message: string): void;
    selected?(session: Row | null): void;
    openSession?(id: string): Promise<void>;
}
let current: WorkspaceContext | null = null;
export function configureWorkspace(context: WorkspaceContext) { current = { ...context, token: getStorage(STORAGE_KEYS.memberToken) || getStorage(STORAGE_KEYS.apiKey, 'dev-key') }; }
export function workspaceContext() { if (!current)
    throw Error('Workspace not configured'); return current; }
export function nativeId(agentId: string, sessionId: string) { return btoa(String.fromCharCode(...new TextEncoder().encode(agentId))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '') + '.' + sessionId; }
export class ApiError extends Error {
    constructor(message: string, public status = 400, public code?: string, public retryAfter?: string) { super(message); }
}
export async function core(path: string, init: RequestInit = {}, token?: string) {
    const authorization = token ?? (getStorage(STORAGE_KEYS.memberToken) || getStorage(STORAGE_KEYS.apiKey, 'dev-key'));
    return fetch('/api/orchestration' + path, { ...init, headers: { ...(init.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...Object.fromEntries(new Headers(init.headers)), Authorization: 'Bearer ' + authorization } });
}
export async function coreJson(path: string, init?: RequestInit, token?: string) { const response = await core(path, init, token); const data = await response.json().catch(() => ({})); if (!response.ok)
    throw new ApiError(data.error ?? response.statusText, response.status, data.code); return data; }
export const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
export function relativePath(path: string, allowRoot = false) {
    const relative = path === '/workspace' && allowRoot ? '' : path.startsWith('/workspace/') ? path.slice(11) : null;
    if (relative === null || (!relative && !allowRoot) || /[\\\u0000-\u001f]/.test(relative) || relative.split('/').some(part => part === '.' || part === '..') || relative.startsWith('.pi-links/'))
        throw new ApiError('Only your workspace files can be used', 403);
    return relative;
}
export const encodedPath = (path: string) => path.split('/').map(encodeURIComponent).join('/');
export const escapeHtml = (value: unknown) => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));
