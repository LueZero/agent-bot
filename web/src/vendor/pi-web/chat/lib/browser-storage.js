import { scopedLocalStorage as localStorage, scopedSessionStorage as sessionStorage } from "../../../../components/bot/pi-chat/storage";
/** The page's `localStorage`, or null on the server or where the browser blocks it. */
export function getBrowserStorage() {
    if (typeof window === "undefined")
        return null;
    try {
        return localStorage ?? null;
    }
    catch {
        return null;
    }
}
