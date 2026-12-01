export const SESSION_ROW_CONTEXT_MENU_EVENT = "pi-web:session-row-contextmenu";
/** Returns true when a synchronous listener claims the context menu. */
export function dispatchSessionRowContextMenu(detail, target = window) {
    const event = new CustomEvent(SESSION_ROW_CONTEXT_MENU_EVENT, {
        cancelable: true,
        detail,
    });
    return !target.dispatchEvent(event);
}
