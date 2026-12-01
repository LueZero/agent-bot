import { sideChatTitle } from "./session-family";
/**
 * A side chat never opens as the main chat (ADR 0007): it lives in its parent's
 * right panel. Picking its search hit opens the parent and then the side chat's
 * tab. Null for every other session, which the hit selects as usual.
 */
export function sideChatHit(session, sessions, untitled) {
    if (session.relation?.kind !== "side")
        return null;
    const parentSessionId = session.relation.parentSessionId;
    const parent = sessions.find((item) => item.id === parentSessionId);
    const parentTitle = parent?.name || parent?.firstMessage || undefined;
    // Numbered among its own parent's side chats, as the Agents switcher does. The
    // hit itself counts even when the caller's list has not listed it yet (a
    // search can read a catalogue newer than the page), so the row and its tab
    // carry the same number.
    const siblings = sessions.filter((item) => item.relation?.kind === "side" && item.relation.parentSessionId === parentSessionId);
    const members = siblings.some((item) => item.id === session.id) ? siblings : [...siblings, session];
    return { parentSessionId, ...(parentTitle ? { parentTitle } : {}), label: sideChatTitle(session, untitled, members) };
}
