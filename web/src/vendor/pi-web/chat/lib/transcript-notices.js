// Client-safe: the transcript notices pi's TUI shows under its `notices.*`
// settings (#1265; one `showCacheMissNotices` before pi 1.6.1). The server
// derives them from the session entries (lib/transcript-notices-server.ts) and
// hangs them on the chat message they follow; the chat renders them as one
// line each.
/** pi's `notices` settings (1.6.1), one per kind of notice, in its /settings order. */
export const NOTICE_SETTING_KEYS = ["cacheMisses", "cacheWarming", "compactionCosts", "reasoningDrops"];
/** pi's `SETTINGS_DEFAULTS.notices`: all off. */
export const DEFAULT_NOTICE_SETTINGS = {
    cacheMisses: false,
    cacheWarming: false,
    compactionCosts: false,
    reasoningDrops: false,
};
/** The setting that shows each kind of notice. */
export const NOTICE_SETTING_OF_KIND = {
    cache_miss: "cacheMisses",
    cache_warm: "cacheWarming",
    summary_cost: "compactionCosts",
    reasoning_dropped: "reasoningDrops",
};
export function isNoticeSettingKey(value) {
    return typeof value === "string" && NOTICE_SETTING_KEYS.includes(value);
}
/** The property a chat message carries its notices in; never part of pi's message. */
export const TRANSCRIPT_NOTICES_KEY = "transcriptNotices";
/** The notices a chat message carries; empty for one without. */
export function getTranscriptNotices(message) {
    if (typeof message !== "object" || message === null)
        return [];
    const notices = message[TRANSCRIPT_NOTICES_KEY];
    return Array.isArray(notices) ? notices : [];
}
/** A copy of `message` carrying `notices`; the message itself when there are none. */
export function withTranscriptNotices(message, notices) {
    if (!notices || notices.length === 0)
        return message;
    return { ...message, [TRANSCRIPT_NOTICES_KEY]: [...notices] };
}
/** pi's TUI `formatTokens()`: 950, 8.5k, 85k, 1.2M (these notices and a reply's usage line). */
export function formatNoticeTokens(count) {
    if (count < 1000)
        return count.toString();
    if (count < 10_000)
        return `${(count / 1000).toFixed(1)}k`;
    if (count < 1_000_000)
        return `${Math.round(count / 1000)}k`;
    if (count < 10_000_000)
        return `${(count / 1_000_000).toFixed(1)}M`;
    return `${Math.round(count / 1_000_000)}M`;
}
/** The TUI's cost suffix: shown from a cent up, two decimals. */
export function formatNoticeCost(cost) {
    return cost >= 0.01 ? `$${cost.toFixed(2)}` : undefined;
}
/** The TUI's cache-warming cost: six decimals, trailing zeros past the third dropped. */
export function formatCacheWarmCost(cost) {
    return `$${cost.toFixed(6).replace(/(\.\d{3}\d*?)0+$/, "$1")}`;
}
/** The cache misses of `messages` added up, for a folded Process details header; undefined when none. */
export function summarizeCacheMisses(messages) {
    let summary;
    for (const message of messages) {
        for (const notice of getTranscriptNotices(message)) {
            if (notice.kind !== "cache_miss")
                continue;
            summary ??= { count: 0, missedTokens: 0, missedCost: 0 };
            summary.count += 1;
            summary.missedTokens += notice.missedTokens;
            summary.missedCost += notice.missedCost;
        }
    }
    return summary;
}
