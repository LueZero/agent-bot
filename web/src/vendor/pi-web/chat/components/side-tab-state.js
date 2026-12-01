export const sideTabsKey = (rootSessionId) => `pi-web:side-tabs:${rootSessionId}`;
/** A saved state with one more side tab, active and shown: what returning to its main session restores. */
export function appendSideTab(raw, sessionId, label) {
    let tabs = [];
    try {
        const saved = JSON.parse(raw ?? "null");
        if (Array.isArray(saved?.tabs))
            tabs = saved.tabs;
    }
    catch { /* a broken entry is replaced */ }
    return JSON.stringify({ tabs: [...tabs, { sessionId, label, side: true }], activeId: `agent:${sessionId}`, open: true });
}
export function restoreSideTabs(raw, rootSessionId, sessions) {
    try {
        const saved = JSON.parse(raw ?? "null");
        const tabs = [];
        for (const tab of Array.isArray(saved?.tabs) ? saved.tabs : []) {
            if (typeof tab?.sessionId !== "string" || typeof tab.label !== "string")
                continue;
            const session = sessions.find((item) => item.id === tab.sessionId);
            if (session?.relation?.kind !== "side" || session.relation.parentSessionId !== rootSessionId || tabs.some((item) => item.sessionId === tab.sessionId))
                continue;
            tabs.push({ sessionId: tab.sessionId, label: tab.label, side: true });
        }
        const activeId = tabs.some((tab) => `agent:${tab.sessionId}` === saved?.activeId) ? saved.activeId : null;
        return { tabs, activeId, open: saved?.open === true };
    }
    catch {
        return { tabs: [], activeId: null, open: false };
    }
}
