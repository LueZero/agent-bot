import { scopedLocalStorage as localStorage, scopedSessionStorage as sessionStorage } from "../../../../components/bot/pi-chat/storage";
const STORAGE_KEY = "pi-thinking-expanded";
// Broadcast so already-mounted ThinkingBlock instances update when the
// preference changes in the settings panel.
export const THINKING_EXPANDED_EVENT = "pi-thinking-expanded-changed";
export function isThinkingExpandedByDefault() {
    if (typeof window === "undefined")
        return false;
    try {
        return localStorage.getItem(STORAGE_KEY) === "true";
    }
    catch {
        return false;
    }
}
export function setThinkingExpandedByDefault(expanded) {
    try {
        localStorage.setItem(STORAGE_KEY, String(expanded));
    }
    catch {
        // Nothing was saved, so there is no change to announce.
        return;
    }
    window.dispatchEvent(new Event(THINKING_EXPANDED_EVENT));
}
