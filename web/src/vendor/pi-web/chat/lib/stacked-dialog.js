/**
 * Escape and focus for dialogs that can open above another one, such as the
 * trust dialog opened from Settings › MCP. Settings closes on an Escape that
 * reaches `document` in the bubble phase unhandled; a dialog above it takes the
 * key in the capture phase on `document`, which runs before every bubble-phase
 * listener on the way (the focused element's, Settings' own, and the
 * window-level Escape that stops a running agent), and stops it there. One
 * Escape therefore closes only the topmost dialog. Client-safe: the target is
 * passed in, so tests can hand over a stand-in for `document`.
 */
/**
 * An Escape that cancels an input method's composition (a Pinyin candidate,
 * a kana conversion): `isComposing` in Chrome and Firefox, and the IME's
 * keyCode 229 in Safari, which reports the composition's last key with it.
 * The input method keeps such a key.
 */
function cancelsComposition(event) {
    return event.isComposing || event.keyCode === 229;
}
/**
 * Escape for a dialog shown above another: listened for in the capture phase,
 * marked handled (`preventDefault()`) and stopped there (`stopPropagation()`),
 * so nothing below sees it, including handlers that do not check
 * `defaultPrevented`. An Escape that cancels an IME composition is stopped
 * too, but does not close the dialog. Returns the cleanup.
 */
export function listenForStackedDialogEscape(target, onEscape) {
    const handleKeyDown = (event) => {
        if (event.key !== "Escape")
            return;
        // Nothing below the dialog reacts to it, whatever it is for.
        event.stopPropagation();
        if (cancelsComposition(event))
            return;
        event.preventDefault();
        onEscape();
    };
    target.addEventListener("keydown", handleKeyDown, true);
    return () => target.removeEventListener("keydown", handleKeyDown, true);
}
/**
 * Escape for a panel that closes on it (Settings): the bubble phase, and only
 * while nothing nearer handled the key first (`defaultPrevented`), such as a
 * menu or a nested modal inside the panel. An Escape that cancels an IME
 * composition in one of the panel's text boxes is left to the input method,
 * unhandled: closing would throw away what was typed, such as an Add draft.
 * Returns the cleanup.
 */
export function listenForPanelEscape(target, onEscape) {
    const handleKeyDown = (event) => {
        if (event.key !== "Escape" || event.defaultPrevented || cancelsComposition(event))
            return;
        event.preventDefault();
        onEscape();
    };
    target.addEventListener("keydown", handleKeyDown, false);
    return () => target.removeEventListener("keydown", handleKeyDown, false);
}
/**
 * What a dialog opening above another needs once it is on the page: focus
 * moves into it (the dialog element itself, so a screen reader reads its title
 * and nothing is pressed by a stray Enter), Escape closes it alone, and the
 * returned cleanup stops listening and gives focus back to what had it before
 * the dialog opened, when that is still on the page. An opener that went away
 * meanwhile (the restricted-mode banner of a project the dialog just trusted)
 * is left alone: focusing a detached element does nothing.
 */
export function openStackedDialog(doc, dialog, onEscape) {
    const opener = doc.activeElement;
    dialog?.focus({ preventScroll: true });
    const stopListening = listenForStackedDialogEscape(doc, onEscape);
    return () => {
        stopListening();
        if (!opener || !opener.isConnected)
            return;
        const focusable = opener;
        if (typeof focusable.focus === "function")
            focusable.focus({ preventScroll: true });
    };
}
/** Whether focusing an element raises a software keyboard: a text field. */
function entersText(element) {
    if (element.isContentEditable)
        return true;
    const tag = element.tagName?.toUpperCase();
    if (tag === "TEXTAREA")
        return true;
    if (tag !== "INPUT")
        return false;
    const type = (element.type ?? "text").toLowerCase();
    return !["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(type);
}
/**
 * Focus for a modal panel that opens over the page, such as Settings. Focus
 * moves to the panel itself when it opens, unless something inside it has it
 * already (an `autoFocus` field). An opener left focused behind the modal keeps
 * getting its keys: the chat composer a bare `/mcp` opens Settings from would
 * take Escape as Stop while a run streams, so Settings stayed open, and on a
 * phone its software keyboard stayed up over Settings. Call it from a layout
 * effect, which runs before the panel's sections focus their own search boxes
 * in their effects, so the opener is still the element outside.
 *
 * The cleanup gives focus back to the opener when it is still on the page and
 * focus is still the panel's (inside it, which a layout effect's cleanup sees
 * before the panel leaves the page) or fell to the page; focus the user put
 * elsewhere stays. With `restoreTextEntry: false` (a coarse pointer) a text
 * field is left alone: focusing it would raise the software keyboard again over
 * the chat just returned to.
 */
export function focusModalPanel(doc, panel, { restoreTextEntry = true } = {}) {
    const active = doc.activeElement;
    const inside = Boolean(active && panel && panel.contains(active));
    const opener = active && active !== doc.body && !inside ? active : null;
    if (panel && !inside)
        panel.focus({ preventScroll: true });
    return () => {
        if (!opener || !opener.isConnected)
            return;
        if (!restoreTextEntry && entersText(opener))
            return;
        const now = doc.activeElement;
        if (now && now !== doc.body && !(panel && panel.contains(now)))
            return;
        const focusable = opener;
        if (typeof focusable.focus === "function")
            focusable.focus({ preventScroll: true });
    };
}
/**
 * Moves focus to `target` when the element that had it left the page, so focus
 * fell back to `body` (or nowhere): a control that went away under the
 * keyboard, such as Settings › MCP's Trust… button, which the trust dialog
 * hands focus back to on close and the panel's reload then removes with its
 * notice. Focus anywhere else is where the user put it, and stays. Returns
 * whether it moved focus.
 */
export function focusIfLost(doc, target) {
    const active = doc.activeElement;
    if (!target || (active && active !== doc.body))
        return false;
    target.focus({ preventScroll: true });
    return true;
}
/**
 * Focus after a change whose control was disabled while it ran, such as a
 * switch in Settings › MCP: a focused element that becomes disabled loses
 * focus (the HTML focus-fixup rule drops it to `body`), so a keyboard user
 * would land on the page behind the panel. Focus goes back to that control,
 * or to `fallback` when the control left the page or is disabled still (a
 * server just turned off that may not be turned on again); as with
 * `focusIfLost()`, only when focus fell to the page. Nothing moves when no
 * control had focus to begin with (a click that focuses nothing, as in Safari).
 */
export function focusAfterChange(doc, control, fallback) {
    if (!control)
        return false;
    return focusIfLost(doc, control.isConnected && !control.disabled ? control : fallback);
}
