import { scopedLocalStorage as localStorage, scopedSessionStorage as sessionStorage } from "../../../../components/bot/pi-chat/storage";
import { getChatStorageScope } from "../../../../components/bot/pi-chat/storage";
"use client";
import { useSyncExternalStore } from "react";
export const CHAT_CONTENT_WIDTH_DEFAULT = 820;
export const CHAT_CONTENT_WIDTH_MIN = 820;
export const CHAT_CONTENT_WIDTH_MAX = 2000;
export const CHAT_CONTENT_WIDTH_STORAGE_KEY = "pi-chat-content-width";
export const CHAT_CONTENT_FONT_SIZE_DEFAULT = 14;
export const CHAT_CONTENT_FONT_SIZE_MIN = 12;
export const CHAT_CONTENT_FONT_SIZE_MAX = 24;
export const CHAT_CONTENT_FONT_SIZE_STORAGE_KEY = "pi-chat-content-font-size";
export const TERMINAL_FONT_SIZE_DEFAULT = 13;
const DEFAULT_APPEARANCE = {
    width: CHAT_CONTENT_WIDTH_DEFAULT,
    fontSize: CHAT_CONTENT_FONT_SIZE_DEFAULT,
};
let appearance = null; let snapshotScope = getChatStorageScope();
const listeners = new Set();
export function clampChatContentWidth(value) {
    const width = Number(value);
    if (!Number.isFinite(width))
        return CHAT_CONTENT_WIDTH_DEFAULT;
    return Math.max(CHAT_CONTENT_WIDTH_MIN, Math.min(CHAT_CONTENT_WIDTH_MAX, Math.round(width)));
}
export function clampChatContentFontSize(value) {
    const size = Number(value ?? CHAT_CONTENT_FONT_SIZE_DEFAULT);
    if (!Number.isFinite(size))
        return CHAT_CONTENT_FONT_SIZE_DEFAULT;
    return Math.max(CHAT_CONTENT_FONT_SIZE_MIN, Math.min(CHAT_CONTENT_FONT_SIZE_MAX, Math.round(size)));
}
/**
 * The terminal follows the chat font size as code blocks do: the same step, from its own 13px at
 * the chat default (14px chat is a 13px terminal, 18px chat a 17px one).
 */
export function terminalFontSize(chatFontSize) {
    return clampChatContentFontSize(chatFontSize) - CHAT_CONTENT_FONT_SIZE_DEFAULT + TERMINAL_FONT_SIZE_DEFAULT;
}
function readStoredPreference(key) {
    try {
        return localStorage.getItem(key);
    }
    catch {
        return null;
    }
}
function applyAppearance({ width, fontSize }) {
    if (typeof document === "undefined")
        return;
    document.querySelector(".pi-chat")?.style.setProperty("--chat-content-max-width", `${width}px`);
    document.querySelector(".pi-chat")?.style.setProperty("--chat-content-font-size", `${fontSize}px`);
}
function getSnapshot() {
 if (snapshotScope !== getChatStorageScope()) { snapshotScope = getChatStorageScope(); appearance = null; }
    if (typeof window === "undefined")
        return DEFAULT_APPEARANCE;
    if (!appearance) {
        appearance = {
            width: clampChatContentWidth(readStoredPreference(CHAT_CONTENT_WIDTH_STORAGE_KEY)),
            fontSize: clampChatContentFontSize(readStoredPreference(CHAT_CONTENT_FONT_SIZE_STORAGE_KEY)),
        };
        applyAppearance(appearance);
    }
    return appearance;
}
/** Also used by the transcript's skipped rows: a new font size leaves them sized for the old one. */
export function subscribeChatAppearance(listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
function setPreference(key, value) {
    const nextValue = key === "width" ? clampChatContentWidth(value) : clampChatContentFontSize(value);
    appearance = { ...getSnapshot(), [key]: nextValue };
    applyAppearance(appearance);
    try {
        localStorage.setItem(key === "width" ? CHAT_CONTENT_WIDTH_STORAGE_KEY : CHAT_CONTENT_FONT_SIZE_STORAGE_KEY, String(nextValue));
    }
    catch {
        // Best-effort browser preference persistence.
    }
    listeners.forEach((listener) => listener());
}
const setWidth = (value) => setPreference("width", value);
const setFontSize = (value) => setPreference("fontSize", value);
export function useChatAppearance() {
    const snapshot = useSyncExternalStore(subscribeChatAppearance, getSnapshot, () => DEFAULT_APPEARANCE);
    return { ...snapshot, setWidth, setFontSize };
}
