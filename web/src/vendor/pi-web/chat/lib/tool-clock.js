import { recordedMs } from "./turn-duration";
export const NO_TOOL_CLOCKS = new Map();
/**
 * The clocks after a tool event. A start counts from `now`, or from `now - elapsedMs` when the
 * server replays the start of a call already running (a reload, a reconnect); a call that has a
 * clock keeps it. An end keeps pi's `durationMs`, or drops the clock without one (a call refused
 * before it ran). Calls a tool made itself (a codemode script's) have none. Returns `clocks` itself
 * when nothing changes.
 */
export function applyToolClockEvent(clocks, event, now) {
    const id = event.toolCallId;
    if (typeof id !== "string" || (typeof event.parentToolCallId === "string" && event.parentToolCallId !== ""))
        return clocks;
    if (event.type === "tool_execution_start") {
        if (clocks.has(id))
            return clocks;
        const next = new Map(clocks);
        next.set(id, { startedAt: now - (recordedMs(event.elapsedMs) ?? 0) });
        return next;
    }
    if (event.type === "tool_execution_end") {
        const durationMs = recordedMs(event.durationMs);
        if (durationMs === undefined)
            return withoutToolClock(clocks, id);
        const next = new Map(clocks);
        next.set(id, { durationMs });
        return next;
    }
    return clocks;
}
/** The clocks without a call's: its result message has arrived. */
export function withoutToolClock(clocks, id) {
    if (!clocks.has(id))
        return clocks;
    const next = new Map(clocks);
    next.delete(id);
    return next;
}
/**
 * The clocks a reconnect keeps: ended calls' measured times. The server replays only calls still
 * running, and an ended call of a parallel batch waits for its siblings before its result arrives.
 */
export function endedToolClocks(clocks) {
    const next = new Map([...clocks].filter(([, clock]) => "durationMs" in clock));
    return next.size === clocks.size ? clocks : next.size ? next : NO_TOOL_CLOCKS;
}
/** A clock's time at `now`: the run so far, or pi's measured time. */
export function toolClockMs(clock, now) {
    return "durationMs" in clock ? clock.durationMs : Math.max(0, now - clock.startedAt);
}
