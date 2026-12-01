export function findChatScrollAnchor(candidates, viewportTop) {
    let candidate = candidates[0];
    for (const item of candidates) {
        if (item.top > viewportTop)
            break;
        candidate = item;
    }
    if (!candidate)
        return null;
    return {
        anchorEntryId: candidate.entryId,
        anchorOffset: candidate.top - viewportTop,
    };
}
