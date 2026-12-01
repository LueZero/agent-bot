import { scopedLocalStorage as localStorage, scopedSessionStorage as sessionStorage } from "../../../../components/bot/pi-chat/storage";
"use client";
import { useSyncExternalStore } from "react";
import { DEFAULT_FONT_PREFERENCES, FONT_STORAGE_KEYS, FONT_WEIGHT_DEFAULT, fontFamilyOverride, readFontPreference, readFontWeight, } from "../lib/font-preferences";
const FONT_KINDS = ["ui", "mono"];
const PREFERENCE_KEYS = Object.keys(FONT_STORAGE_KEYS);
let preferences = null;
const listeners = new Set();
function readStoredPreferences() {
    const next = { ...DEFAULT_FONT_PREFERENCES };
    for (const kind of FONT_KINDS) {
        try {
            next[kind] = readFontPreference(localStorage.getItem(FONT_STORAGE_KEYS[kind]));
            const weightKey = `${kind}Weight`;
            next[weightKey] = readFontWeight(localStorage.getItem(FONT_STORAGE_KEYS[weightKey]));
        }
        catch {
            // Browser preferences remain usable when storage is blocked.
        }
    }
    return next;
}
function applyPreferences(next) {
    for (const kind of FONT_KINDS) {
        const property = `--font-${kind}`;
        const value = fontFamilyOverride(kind, next[kind]);
        if (value)
            document.querySelector(".pi-chat")?.style.setProperty(property, value);
        else
            document.querySelector(".pi-chat")?.style.removeProperty(property);
        const weight = next[`${kind}Weight`];
        if (weight === FONT_WEIGHT_DEFAULT)
            document.querySelector(".pi-chat")?.style.removeProperty(`${property}-weight`);
        else
            document.querySelector(".pi-chat")?.style.setProperty(`${property}-weight`, String(weight));
    }
}
function getSnapshot() {
    if (typeof window === "undefined")
        return DEFAULT_FONT_PREFERENCES;
    if (!preferences) {
        preferences = readStoredPreferences();
        applyPreferences(preferences);
    }
    return preferences;
}
function notify() {
    listeners.forEach((listener) => listener());
}
function onStorage(event) {
    if (event.key !== null && !Object.values(FONT_STORAGE_KEYS).includes(event.key))
        return;
    const next = readStoredPreferences();
    const current = getSnapshot();
    if (PREFERENCE_KEYS.every((key) => next[key] === current[key]))
        return;
    preferences = next;
    applyPreferences(next);
    notify();
}
/** Also used by the terminal: changing a font must not recreate its shell or stream. */
export function subscribeFontPreferences(listener) {
    if (listeners.size === 0)
        window.addEventListener("storage", onStorage);
    listeners.add(listener);
    getSnapshot();
    return () => {
        listeners.delete(listener);
        if (listeners.size === 0)
            window.removeEventListener("storage", onStorage);
    };
}
function setPreferences(next) {
    const current = getSnapshot();
    const changedKeys = PREFERENCE_KEYS.filter((key) => current[key] !== next[key]);
    if (!changedKeys.length)
        return;
    preferences = next;
    applyPreferences(next);
    for (const key of changedKeys) {
        try {
            if (next[key] === DEFAULT_FONT_PREFERENCES[key])
                localStorage.removeItem(FONT_STORAGE_KEYS[key]);
            else
                localStorage.setItem(FONT_STORAGE_KEYS[key], String(next[key]));
        }
        catch {
            // Apply in memory even if the browser cannot save the preference.
        }
    }
    notify();
}
export function setFontPreference(kind, value) {
    setPreferences({ ...getSnapshot(), [kind]: readFontPreference(value) });
}
export function setFontWeight(kind, value) {
    setPreferences({ ...getSnapshot(), [`${kind}Weight`]: readFontWeight(value) });
}
/** Reset this font's family and weight together, leaving the other font unchanged. */
export function resetFontPreference(kind) {
    setPreferences({ ...getSnapshot(), [kind]: "", [`${kind}Weight`]: FONT_WEIGHT_DEFAULT });
}
export function useFontPreferences() {
    const snapshot = useSyncExternalStore(subscribeFontPreferences, getSnapshot, () => DEFAULT_FONT_PREFERENCES);
    return { ...snapshot, setFontPreference, setFontWeight, resetFontPreference };
}
