// Upstream UI preferences are scoped; platform tokens remain in the existing storage module.
let scope = 'anonymous';
export function setChatStorageScope(userId: string) { scope = encodeURIComponent(userId); }
export function getChatStorageScope() { return scope; }
export function scopedMap<K, V>(entries?: Iterable<readonly [
    K,
    V
]>): Map<K, V> { const stores = new Map<string, Map<K, V>>(); return new Proxy(new Map<K, V>(), { get(_target, property) { let value = stores.get(scope); if (!value) {
        value = new Map<K, V>(entries);
        stores.set(scope, value);
    } const member = Reflect.get(value, property, value); return typeof member === 'function' ? member.bind(value) : member; } }); }
export function scopedSet<K>(entries?: Iterable<K>): Set<K> { const stores = new Map<string, Set<K>>(); return new Proxy(new Set<K>(), { get(_target, property) { let value = stores.get(scope); if (!value) {
        value = new Set<K>(entries);
        stores.set(scope, value);
    } const member = Reflect.get(value, property, value); return typeof member === 'function' ? member.bind(value) : member; } }); }
function scoped(kind: 'localStorage' | 'sessionStorage'): Storage {
    const prefix = () => `pi-chat:${scope}:`;
    return {
        get length() { return Object.keys(window[kind]).filter(key => key.startsWith(prefix())).length; },
        key(index) { return Object.keys(window[kind]).filter(key => key.startsWith(prefix()))[index]?.slice(prefix().length) ?? null; },
        getItem(key) { return window[kind].getItem(prefix() + key); },
        setItem(key, value) { window[kind].setItem(prefix() + key, value); },
        removeItem(key) { window[kind].removeItem(prefix() + key); },
        clear() { Object.keys(window[kind]).filter(key => key.startsWith(prefix())).forEach(key => window[kind].removeItem(key)); },
    };
}
export const scopedLocalStorage = scoped('localStorage');
export const scopedSessionStorage = scoped('sessionStorage');
