/** The hidden message at the end of a side chat's inherited history; the chat draws its line there. */
export const SIDE_BOUNDARY_MESSAGE_TYPE = "pi-web:side-boundary";
/** The name a side chat starts with, until its first question replaces it. */
export const SIDE_SESSION_NAME = "Side chat";
const SIDE_NAME_MAX_LENGTH = 40;
/** Text as a side chat's name: its first line, shortened. */
export function sideChatNameFromText(text) {
    const line = text.trim().split("\n")[0].trim();
    if (!line)
        return null;
    return line.length > SIDE_NAME_MAX_LENGTH ? `${line.slice(0, SIDE_NAME_MAX_LENGTH).trimEnd()}…` : line;
}
/** A side chat's name from a message it is sent. Commands name nothing. */
export function sideChatNameFrom(message) {
    const text = message.trim();
    return text.startsWith("/") || text.startsWith("!") ? null : sideChatNameFromText(text);
}
/** An unnamed side chat has the same number in the tab and the Agents family. */
export function sideChatTitle(session, untitled, family) {
    if (session.name && session.name !== SIDE_SESSION_NAME)
        return session.name;
    const sides = family.filter((item) => item.relation?.kind === "side")
        .sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
    const index = sides.findIndex((item) => item.id === session.id);
    return index < 0 ? untitled : `${untitled} ${index + 1}`;
}
export function isHiddenRelation(relation) {
    return relation?.kind === "subagent" || relation?.kind === "side";
}
function resolveFamilyRoots(sessions) {
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const roots = new Map();
    for (const session of sessions) {
        if (roots.has(session.id))
            continue;
        const path = [];
        const visited = new Set();
        let currentId = session.id;
        let rootId = null;
        while (true) {
            if (roots.has(currentId)) {
                rootId = roots.get(currentId) ?? null;
                break;
            }
            if (visited.has(currentId))
                break;
            visited.add(currentId);
            path.push(currentId);
            const current = byId.get(currentId);
            if (!current)
                break;
            if (!isHiddenRelation(current.relation)) {
                rootId = current.id;
                break;
            }
            currentId = current.relation.parentSessionId;
        }
        for (const id of path)
            roots.set(id, rootId);
    }
    return roots;
}
/** Groups visible main/fork sessions with every persisted subagent descendant. */
export function listSessionFamilies(sessions) {
    const rootsBySessionId = resolveFamilyRoots(sessions);
    const families = new Map();
    for (const session of sessions) {
        if (isHiddenRelation(session.relation))
            continue;
        families.set(session.id, {
            root: session,
            subagents: [],
            latestModified: session.modified,
        });
    }
    for (const session of sessions) {
        if (!isHiddenRelation(session.relation))
            continue;
        const rootId = rootsBySessionId.get(session.id);
        const family = rootId ? families.get(rootId) : undefined;
        if (!family)
            continue;
        family.subagents.push(session);
        if (session.modified > family.latestModified)
            family.latestModified = session.modified;
    }
    return [...families.values()].sort((a, b) => b.latestModified.localeCompare(a.latestModified));
}
export function getSessionFamily(sessions, sessionId) {
    if (!sessionId)
        return null;
    return listSessionFamilies(sessions).find((family) => (family.root.id === sessionId
        || family.subagents.some((session) => session.id === sessionId))) ?? null;
}
/**
 * The Agents strip under the chat toolbar (#1658): while the main chat shows a member of a
 * family other than its root, every member in creation order, so the chips never move as runs
 * start and end. On the root only while the strip is locked and the family has a member; null
 * otherwise, and while the main chat shows no family member.
 */
export function getAgentStripMembers(family, selectedSessionId, locked = false) {
    if (!family || !selectedSessionId)
        return null;
    if (family.root.id === selectedSessionId) {
        if (!locked || family.subagents.length === 0)
            return null;
    }
    else if (!family.subagents.some((session) => session.id === selectedSessionId)) {
        return null;
    }
    return [...family.subagents].sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
}
/** Subagents of a family that the sidebar's running poll lists. */
export function countRunningSubagents(subagents, runningSessionIds) {
    return subagents.filter((session) => runningSessionIds.has(session.id)).length;
}
/** The top bar's Agents badge: how many run while any does, else how many there are. */
export function getAgentsBadge(subagents, runningSessionIds) {
    const running = countRunningSubagents(subagents, runningSessionIds);
    return running > 0 ? { count: running, running: true } : { count: subagents.length, running: false };
}
