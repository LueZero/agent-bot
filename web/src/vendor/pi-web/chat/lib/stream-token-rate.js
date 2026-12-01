// A reply that finishes while its chat is not shown is never looked up again;
// only the newest few are kept.
const MAX_TRACKED_REPLIES = 32;
const starts = new Map();
/** A streaming reply's identity: pi stamps its message when the request starts. */
export function streamRateKey(message) {
    if (typeof message.timestamp !== "number")
        return null;
    return `${message.provider ?? ""}/${message.model ?? ""}@${message.timestamp}`;
}
export function streamRateStart(key, tokens, now) {
    const known = key === null ? undefined : starts.get(key);
    if (known)
        return known;
    // Joining a reply already under way with no record (a page reload): the
    // tokens already there took an unknown time, so only later ones count.
    const start = { at: now, tokens };
    if (key !== null) {
        starts.set(key, start);
        if (starts.size > MAX_TRACKED_REPLIES)
            starts.delete(starts.keys().next().value);
    }
    return start;
}
export function streamTokensPerSecond(start, tokens, now) {
    const elapsedSeconds = (now - start.at) / 1000;
    return elapsedSeconds > 0.5 ? (tokens - start.tokens) / elapsedSeconds : null;
}
