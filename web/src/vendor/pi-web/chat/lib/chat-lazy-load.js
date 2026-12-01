export const VISIBLE_PAGE_SIZE = 50;
export const CHAT_SCROLL_TAIL_TOLERANCE = 8;
export const CHAT_SCROLL_REATTACH_TOLERANCE = 96;
export function getVisibleRenderWindow(totalCount, visibleCount) {
    const clampedVisibleCount = Math.min(Math.max(visibleCount, 0), Math.max(totalCount, 0));
    const startIndex = Math.max(0, totalCount - clampedVisibleCount);
    return { startIndex, hasMore: startIndex > 0 };
}
export function getNextVisibleCount(currentVisibleCount, pageSize = VISIBLE_PAGE_SIZE) {
    return currentVisibleCount + pageSize;
}
export function captureScrollDistance(scrollHeight, scrollTop) {
    return scrollHeight - scrollTop;
}
export function restoreScrollTop(scrollHeight, savedDistance) {
    return Math.max(0, scrollHeight - savedDistance);
}
export function isScrollAtTail(scrollTop, clientHeight, scrollHeight, tolerance = CHAT_SCROLL_TAIL_TOLERANCE) {
    return scrollTop + clientHeight >= scrollHeight - tolerance;
}
export function getLiveFollowAttached(wasAttached, previousScrollTop, scrollTop, clientHeight, scrollHeight, reattachTolerance = CHAT_SCROLL_REATTACH_TOLERANCE) {
    if (isScrollAtTail(scrollTop, clientHeight, scrollHeight))
        return true;
    if (scrollTop < previousScrollTop)
        return false;
    if (!wasAttached
        && scrollTop > previousScrollTop
        && isScrollAtTail(scrollTop, clientHeight, scrollHeight, reattachTolerance))
        return true;
    return wasAttached;
}
export function shouldShowScrollToLatest(scrollTop, clientHeight, scrollHeight, tolerance = CHAT_SCROLL_TAIL_TOLERANCE) {
    if (scrollHeight <= clientHeight)
        return false;
    return !isScrollAtTail(scrollTop, clientHeight, scrollHeight, tolerance);
}
export function getPromptAnchorSpacerHeight(targetTop, contentEnd, clientHeight) {
    const clampedTargetTop = Math.max(0, targetTop);
    if (clampedTargetTop === 0)
        return 0;
    return Math.max(0, Math.ceil(clampedTargetTop + clientHeight - Math.max(0, contentEnd)));
}
