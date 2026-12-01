/**
 * Links that open a session or a fresh composer of this Agent Bot, and the click
 * rule that keeps an ordinary session-link click inside the page.
 *
 * `?session=<id>` alone, resolved against the page the link sits on: the
 * origin and path stay (a sub-path deployment keeps its prefix), and every
 * other query parameter and the hash go. A stale `?cwd=` must go: it wins
 * over `session` in getInitialNavigation() and would open a fresh composer
 * instead. The explicit `session` also wins over a tab's remembered session
 * (withTabOpen()), so a new tab opens the linked session whatever it inherits.
 */
/** A same-instance link to one session; the id is encoded, never a URL of its own. */
export function sessionDeepLink(sessionId) {
    const query = new URLSearchParams(location.search);
    query.set("session", sessionId);
    return location.pathname + "?" + query;
}
/** A same-instance fresh-composer link; cwd wins over any remembered session. */
export function newSessionDeepLink(cwd) {
    const query = new URLSearchParams(location.search);
    query.delete("session");
    query.set("cwd", cwd);
    return location.pathname + "?" + query;
}
/**
 * A primary-button click (or Enter on a focused link) without modifiers:
 * the page handles it in place. Anything else (Ctrl/Cmd, Shift, Alt, another
 * button) is the browser's: a new tab, a new window, a download, as the user
 * and the browser decide.
 */
export function isPlainActivation(event) {
    return !event.defaultPrevented
        && event.button === 0
        && !event.ctrlKey
        && !event.metaKey
        && !event.shiftKey
        && !event.altKey;
}
