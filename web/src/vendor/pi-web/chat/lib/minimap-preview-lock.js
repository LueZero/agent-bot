/**
 * Per-browser choice of the minimap's lock toggle: while locked, hovering the
 * minimap does not open the turn preview. ChatWindow remounts per session, so
 * the choice lives here rather than in component state. Falls back to
 * unlocked (`lib/browser-flag.ts`).
 */
import { loadBrowserFlag, saveBrowserFlag } from "./browser-flag";
const STORAGE_KEY = "pi-web:minimap-preview-locked";
export function loadMinimapPreviewLocked(storage) {
    return loadBrowserFlag(STORAGE_KEY, storage);
}
export function saveMinimapPreviewLocked(locked, storage) {
    saveBrowserFlag(STORAGE_KEY, locked, storage);
}
