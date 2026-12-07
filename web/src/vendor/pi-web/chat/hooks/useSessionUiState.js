import { platformFetch as fetch } from "../../../../components/bot/pi-chat/transport";
"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { applySessionUiStateRequest, emptySessionUiState, normalizeSessionUiState, snapshotSessionUiFlags, } from "../lib/session-ui-state-shared";
import { errorMessage } from "../lib/errors";
const SESSION_UI_STATE_URL = "/pi-native-api/sessions/ui-state";
async function responseError(response) {
    try {
        const data = await response.json();
        if (data && typeof data === "object" && typeof data.error === "string") {
            return data.error;
        }
    }
    catch {
        // Not JSON: fall back to the status.
    }
    return `HTTP ${response.status}`;
}
async function readState(response) {
    if (!response.ok)
        throw new Error(await responseError(response));
    const data = await response.json();
    const state = data && typeof data === "object" ? normalizeSessionUiState(data.state) : null;
    if (!state)
        throw new Error("Invalid session UI state response");
    return state;
}
/**
 * Pin, archive and project order state of the sidebar (`/pi-native-api/sessions/ui-state`).
 *
 * The local state is always the last server state with every queued write
 * replayed on top, so a GET or a write response that lands while other writes
 * are queued never drops their optimistic effect. Writes run one at a time in
 * call order (archive, then undo, stays ordered on the server).
 */
export function useSessionUiState() {
    const [state, setState] = useState(emptySessionUiState);
    const [loaded, setLoaded] = useState(false);
    const [synced, setSynced] = useState(false);
    const [error, setError] = useState(null);
    const serverStateRef = useRef(state);
    const localStateRef = useRef(state);
    const pendingRef = useRef([]);
    const writeChainRef = useRef(Promise.resolve());
    // Bumped by every GET and every adopted write response: older GETs are stale.
    const loadIdRef = useRef(0);
    const refreshInFlightRef = useRef(null);
    const publish = useCallback(() => {
        let next = serverStateRef.current;
        for (const { request, now } of pendingRef.current) {
            next = applySessionUiStateRequest(next, request, now).state;
        }
        localStateRef.current = next;
        setState(next);
    }, []);
    // keepError: the rollback after a failed write must not hide that failure.
    const load = useCallback(async (keepError) => {
        const loadId = ++loadIdRef.current;
        refreshInFlightRef.current = loadId;
        try {
            const response = await fetch(SESSION_UI_STATE_URL, { cache: "no-store" });
            const next = await readState(response);
            if (loadId !== loadIdRef.current)
                return;
            serverStateRef.current = next;
            publish();
            if (!keepError)
                setError(null);
            setLoaded(true);
            setSynced(true);
        }
        catch (err) {
            if (loadId !== loadIdRef.current)
                return;
            setError(errorMessage(err));
            setLoaded(true);
        }
        finally {
            if (refreshInFlightRef.current === loadId)
                refreshInFlightRef.current = null;
        }
    }, [publish]);
    const refresh = useCallback(() => load(false), [load]);
    const noteRevision = useCallback((revision, snapshot) => {
        if (typeof revision !== "number" || !Number.isFinite(revision))
            return;
        if (pendingRef.current.length > 0)
            return;
        if (revision === serverStateRef.current.revision)
            return;
        // A current GET is already on its way; a stale one does not count.
        if (refreshInFlightRef.current !== null && refreshInFlightRef.current === loadIdRef.current)
            return;
        const next = normalizeSessionUiState(snapshot);
        if (next?.revision === revision && revision > serverStateRef.current.revision) {
            serverStateRef.current = next;
            publish();
            setError(null);
            setLoaded(true);
            setSynced(true);
            return;
        }
        void refresh();
    }, [publish, refresh]);
    const apply = useCallback((request) => {
        const pending = { request, now: Date.now() };
        pendingRef.current = [...pendingRef.current, pending];
        publish();
        const run = async () => {
            let ok = false;
            try {
                const response = await fetch(SESSION_UI_STATE_URL, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(request),
                    cache: "no-store",
                });
                const next = await readState(response);
                // Any GET started before this response may predate the write.
                loadIdRef.current++;
                serverStateRef.current = next;
                setError(null);
                setLoaded(true);
                setSynced(true);
                ok = true;
            }
            catch (err) {
                setError(errorMessage(err));
            }
            pendingRef.current = pendingRef.current.filter((item) => item !== pending);
            publish();
            // Roll back to what the server really holds (the request may or may not have landed).
            if (!ok)
                await load(true);
            return ok;
        };
        const result = writeChainRef.current.then(run, run);
        writeChainRef.current = result;
        return result;
    }, [load, publish]);
    const snapshot = useCallback((ids) => snapshotSessionUiFlags(localStateRef.current, ids), []);
    useEffect(() => {
        void refresh();
    }, [refresh]);
    return useMemo(() => ({ state, loaded, synced, error, refresh, noteRevision, apply, snapshot }), [state, loaded, synced, error, refresh, noteRevision, apply, snapshot]);
}
