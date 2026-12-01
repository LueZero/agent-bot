export const TERMINAL_TABS_KEY = "pi-web:terminal-tabs";
export function newTerminalTab(cwd) {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return { id, cwd };
}
export function restoreTerminalTabs(raw) {
    try {
        const saved = JSON.parse(raw ?? "null");
        const tabs = [];
        for (const tab of Array.isArray(saved?.tabs) ? saved.tabs : []) {
            if (tab && typeof tab.id === "string" && /^[a-f0-9]{32}$/.test(tab.id)
                && typeof tab.cwd === "string" && tab.cwd.trim()
                && !tabs.some((existing) => existing.id === tab.id || existing.cwd === tab.cwd)) {
                tabs.push({ id: tab.id, cwd: tab.cwd, restored: true });
            }
        }
        return { tabs, activeId: tabs.some((tab) => tab.id === saved.activeId) ? saved.activeId : null, open: saved?.open === true };
    }
    catch {
        return { tabs: [], activeId: null, open: false };
    }
}
