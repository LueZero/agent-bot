import { platformFetch as fetch } from "../../../../components/bot/pi-chat/transport";
/** The fork route's refusals of a side chat, as translated notices. */
export const SIDE_REFUSAL_MESSAGES = {
    not_found: "sideChat.error.notFound",
    unsaved: "sideChat.error.unsaved",
    empty: "sideChat.error.empty",
    subagent: "sideChat.error.subagent",
    side: "sideChat.error.side",
};
/** Fork a session into a side chat. `name` is what to call it instead of its first message's first line. */
export async function createSideChat(sourceSessionId, translate, name) {
    const res = await fetch(`/pi-native-api/sessions/${encodeURIComponent(sourceSessionId)}/fork`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ side: true, ...(name ? { name } : {}) }),
        cache: "no-store",
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.sessionId && data.session)
        return { session: data.session };
    return {
        error: data?.code && data.code in SIDE_REFUSAL_MESSAGES
            ? translate(SIDE_REFUSAL_MESSAGES[data.code])
            : data?.error ?? `HTTP ${res.status}`,
    };
}
/** Delete one side chat. Answers the failure to show, or null. */
export async function deleteSideChat(sessionId) {
    const res = await fetch(`/pi-native-api/sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
        cache: "no-store",
    });
    if (res.ok)
        return null;
    const data = await res.json().catch(() => null);
    return { error: data?.error ?? `HTTP ${res.status}` };
}
