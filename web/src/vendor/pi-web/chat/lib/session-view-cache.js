import { scopedMap, scopedSet } from "../../../../components/bot/pi-chat/storage";
const MAX_SESSIONS = 8;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const TTL_MS = 10 * 60_000;
function cache() {
    if (!globalThis.__piSessionViewCache)
        globalThis.__piSessionViewCache = scopedMap();
    return globalThis.__piSessionViewCache;
}
// A snapshot's size, measured once when it is stored: its messages are never
// mutated in place. Summing stored sizes replaced a JSON.stringify of every
// cached session (up to 32 MB) on each store, which ran at every run's end,
// compaction and session switch.
const snapshotSizes = new WeakMap();
function snapshotBytes(snapshot) {
    const known = snapshotSizes.get(snapshot);
    if (known !== undefined)
        return known;
    let bytes;
    try {
        bytes = JSON.stringify(snapshot).length;
    }
    catch {
        // Circular or non-serializable payload — treat as oversize.
        bytes = Number.MAX_SAFE_INTEGER;
    }
    snapshotSizes.set(snapshot, bytes);
    return bytes;
}
function evictToFit() {
    const store = cache();
    while (store.size > MAX_SESSIONS) {
        const oldestKey = store.keys().next().value;
        if (oldestKey === undefined)
            break;
        store.delete(oldestKey);
    }
    let total = 0;
    for (const snapshot of store.values())
        total += snapshotBytes(snapshot);
    while (total > MAX_TOTAL_BYTES && store.size > 0) {
        const oldestKey = store.keys().next().value;
        if (oldestKey === undefined)
            break;
        const removed = store.get(oldestKey);
        store.delete(oldestKey);
        if (removed)
            total -= snapshotBytes(removed);
    }
}
export function getSessionViewSnapshot(sessionId) {
    const snapshot = cache().get(sessionId);
    if (!snapshot)
        return null;
    if (Date.now() - snapshot.savedAt > TTL_MS) {
        cache().delete(sessionId);
        return null;
    }
    // LRU touch.
    cache().delete(sessionId);
    cache().set(sessionId, snapshot);
    return snapshot;
}
/** Store a snapshot; returns false when it was refused (oversize/invalid). */
export function setSessionViewSnapshot(snapshot) {
    if (!snapshot.sessionId || !snapshot.revision)
        return false;
    const store = cache();
    store.delete(snapshot.sessionId);
    const entry = { ...snapshot, savedAt: Date.now() };
    const bytes = snapshotBytes(entry);
    if (bytes > MAX_TOTAL_BYTES)
        return false;
    store.set(entry.sessionId, entry);
    evictToFit();
    return cache().has(entry.sessionId);
}
export function deleteSessionViewSnapshot(sessionId) {
    cache().delete(sessionId);
}
export function clearSessionViewCache() {
    cache().clear();
}
/** True when a cached window still covers every entry the UI has loaded. */
export function snapshotCoversLoadedEntries(snapshot, loadedEntryIds) {
    if (loadedEntryIds.length === 0)
        return true;
    const known = scopedSet([...snapshot.entryIds, ...snapshot.loadedEntryIds]);
    return loadedEntryIds.every((id) => known.has(id));
}
/** Test seam: drop all module state. */
export function resetSessionViewCacheForTests() {
    globalThis.__piSessionViewCache = undefined;
}
export function pruneWorkspaceSessionViews(ids) {
    for (const id of cache().keys())
        if (!ids.has(id))
            cache().delete(id);
}
