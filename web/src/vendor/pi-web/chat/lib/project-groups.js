import { workspaceKeyOf } from "./workspace-memory";
/** Projects sorted by most recent activity and deduplicated by stable key. */
export function getRecentProjects(sessions) {
    const latestByProject = new Map();
    for (const session of sessions) {
        const root = session.projectRoot ?? session.cwd;
        if (!root)
            continue;
        const key = workspaceKeyOf(session);
        const previous = latestByProject.get(key);
        if (!previous || session.modified > previous.modified) {
            latestByProject.set(key, { root, modified: session.modified });
        }
    }
    return [...latestByProject.entries()]
        .sort((a, b) => b[1].modified.localeCompare(a[1].modified))
        .map(([key, { root }]) => ({ key, root }));
}
export function getProjectActivity(sessions, runningSessionIds, unreadSessionIds) {
    const counts = new Map();
    for (const session of sessions) {
        const key = workspaceKeyOf(session);
        if (!key)
            continue;
        let entry = counts.get(key);
        if (!entry) {
            entry = { running: 0, unread: 0 };
            counts.set(key, entry);
        }
        if (runningSessionIds.has(session.id))
            entry.running++;
        if (unreadSessionIds.has(session.id))
            entry.unread++;
    }
    return counts;
}
