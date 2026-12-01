import { useCallback, useEffect, useRef, useState } from "react";
/**
 * The sidebar's two motions (components/SessionSidebar.tsx, app/sidebar.css):
 * the files section below the sessions folding to its header row and back,
 * and the archive view sliding in over the session tree and away again. CSS
 * runs both this long (SessionSidebar.test.mjs checks that the two agree).
 */
export const SIDEBAR_MOTION_MS = 180;
/**
 * A phase ends on its element's own end event (transitionend,
 * animationend), else this long after it should have: an element that never
 * moved (a sidebar not shown, a transition the browser skipped) fires none,
 * and a view left inert or mounted would wait for it forever.
 */
export const SIDEBAR_MOTION_GRACE_MS = 120;
/** The user asked for less motion: nothing moves, every change is instant. */
export function prefersReducedMotion() {
    if (typeof window === "undefined")
        return false;
    try {
        return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    }
    catch {
        return false;
    }
}
/**
 * One motion's phase. The caller starts it with the change it animates (in
 * the same event, so both render together) and ends it from the moving
 * element's end event; the timer ends it if no event comes. A start during
 * a phase replaces it (a fold undone halfway turns back from where it is).
 * Under prefers-reduced-motion no phase starts.
 */
export function useSidebarMotion() {
    const [phase, setPhase] = useState(null);
    const timerRef = useRef(null);
    const clearTimer = useCallback(() => {
        if (timerRef.current === null)
            return;
        clearTimeout(timerRef.current);
        timerRef.current = null;
    }, []);
    const end = useCallback(() => {
        clearTimer();
        setPhase(null);
    }, [clearTimer]);
    const start = useCallback((next) => {
        clearTimer();
        if (prefersReducedMotion()) {
            setPhase(null);
            return;
        }
        setPhase(next);
        timerRef.current = setTimeout(() => {
            timerRef.current = null;
            setPhase(null);
        }, SIDEBAR_MOTION_MS + SIDEBAR_MOTION_GRACE_MS);
    }, [clearTimer]);
    useEffect(() => clearTimer, [clearTimer]);
    return { phase, start, end };
}
/** Still (phase null), what shows is what showed before the motion: the body hidden iff folded. */
export function filesFoldState(collapsed, phase) {
    const folding = collapsed && phase === "out";
    const unfolding = !collapsed && phase === "in";
    return {
        bodyHidden: collapsed && !folding,
        bodyInert: folding,
        moving: folding || unfolding,
        open: !collapsed && !unfolding,
    };
}
/** Still (phase null), what shows is what showed before the motion: the archive alone while open, the tree alone after. */
export function archiveViewState(open, phase) {
    const entering = open && phase === "in";
    const leaving = !open && phase === "out";
    return {
        mainHidden: open && !entering,
        mainInert: entering,
        archiveMounted: open || leaving,
        archiveInert: leaving,
        archiveClass: entering ? "is-entering" : leaving ? "is-leaving" : null,
    };
}
