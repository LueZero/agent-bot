import { useSyncExternalStore } from 'react';
const eventName = 'pi-workspace:navigation';
const subscribe = (listener: () => void) => { addEventListener('popstate', listener); addEventListener(eventName, listener); return () => { removeEventListener('popstate', listener); removeEventListener(eventName, listener); }; };
export function useSearchParams() { return new URLSearchParams(useSyncExternalStore(subscribe, () => location.search, () => '')); }
export function useRouter() { return { replace: (value: string) => { const url = new URL(value, location.href); history.replaceState(history.state, '', url); dispatchEvent(new Event(eventName)); }, push: (value: string) => { const url = new URL(value, location.href); history.pushState(history.state, '', url); dispatchEvent(new Event(eventName)); }, refresh: () => dispatchEvent(new Event(eventName)) }; }
