import { scopedLocalStorage as localStorage, scopedSessionStorage as sessionStorage } from "../../../../components/bot/pi-chat/storage";
import { getBrowserStorage } from "./browser-storage";
/**
 * Per-workspace "last open session" memory.
 *
 * Switching to a workspace (project root or cwd) restores the session the user
 * had open there last, instead of landing on a blank new-session page. Without
 * this, every workspace switch required re-picking the session by hand.
 *
 * The workspace key is the server-provided project identity when known, so
 * Windows path variants and all worktrees of one repo share one memory slot.
 * Transient and legacy session objects fall back to projectRoot/cwd.
 *
 * Stored in localStorage; best-effort (silently ignored when unavailable).
 */
const STORAGE_KEY = "pi-web:last-open-by-workspace";
function readMap(storage) {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw)
        return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed
            : {};
    }
    catch {
        return {};
    }
}
/** The remembered session id for a workspace, or null when none/stale. */
export function getLastOpenSession(workspaceKey, storage = getBrowserStorage()) {
    if (!storage)
        return null;
    try {
        const id = readMap(storage)[workspaceKey];
        return typeof id === "string" && id.length > 0 ? id : null;
    }
    catch {
        return null;
    }
}
export function setLastOpenSession(workspaceKey, sessionId, storage = getBrowserStorage()) {
    if (!storage)
        return;
    try {
        const map = readMap(storage);
        map[workspaceKey] = sessionId;
        storage.setItem(STORAGE_KEY, JSON.stringify(map));
    }
    catch {
        // storage unavailable — memory is best-effort
    }
}
export function clearLastOpen(workspaceKey, storage = getBrowserStorage()) {
    if (!storage)
        return;
    try {
        const map = readMap(storage);
        if (!(workspaceKey in map))
            return;
        delete map[workspaceKey];
        // Keep the store clean: drop the key entirely when nothing is remembered.
        if (Object.keys(map).length === 0)
            storage.removeItem(STORAGE_KEY);
        else
            storage.setItem(STORAGE_KEY, JSON.stringify(map));
    }
    catch {
        // ignore
    }
}
/** Workspace identity for a session: resolved project root when known, else cwd. */
export function workspaceKeyOf(session) {
    return session.projectKey ?? session.projectRoot ?? session.cwd;
}
