import { scopedLocalStorage as localStorage, scopedSessionStorage as sessionStorage } from "../../../../components/bot/pi-chat/storage";
/**
 * A per-browser on/off choice kept in localStorage under its own key, off
 * unless saved on: the minimap's hover-preview lock, the Agents strip's lock.
 * Best-effort: privacy mode or quota errors fall back to off and never throw.
 */
function getBrowserStorage() {
    if (typeof window === "undefined")
        return null;
    try {
        return localStorage;
    }
    catch {
        return null;
    }
}
export function loadBrowserFlag(key, storage = getBrowserStorage()) {
    if (!storage)
        return false;
    try {
        return storage.getItem(key) === "true";
    }
    catch {
        return false;
    }
}
export function saveBrowserFlag(key, on, storage = getBrowserStorage()) {
    if (!storage)
        return;
    try {
        storage.setItem(key, String(on));
    }
    catch {
        // Persistence is best-effort.
    }
}
