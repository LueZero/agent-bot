// Keep an explicit right-panel order without losing tabs opened after the last move.
export function orderPanelTabs(tabs, order) {
    if (!order.length)
        return tabs;
    const byId = new Map(tabs.map((tab) => [tab.id, tab]));
    const ordered = [];
    for (const id of order) {
        const tab = byId.get(id);
        if (tab) {
            ordered.push(tab);
            byId.delete(id);
        }
    }
    return [...ordered, ...byId.values()];
}
export function movePanelTab(ids, source, target, after) {
    if (source === target || !ids.includes(source) || !ids.includes(target))
        return ids;
    const result = ids.filter((id) => id !== source);
    result.splice(result.indexOf(target) + (after ? 1 : 0), 0, source);
    return result;
}
