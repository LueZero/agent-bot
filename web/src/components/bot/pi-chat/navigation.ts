import { useSyncExternalStore } from 'react';
const eventName = 'pi-workspace:navigation';
const subscribe = (listener: () => void) => { addEventListener('popstate', listener); addEventListener(eventName, listener); return () => { removeEventListener('popstate', listener); removeEventListener(eventName, listener); }; };
export function useSearchParams() { return new URLSearchParams(useSyncExternalStore(subscribe, () => location.search, () => '')); }
function navigate(method: 'replaceState' | 'pushState', value: string) {
    const url = new URL(value, location.href);
    const agent = new URLSearchParams(location.search).get('agent');
    if (agent && url.origin === location.origin && url.pathname === location.pathname && !url.searchParams.has('agent'))
        url.searchParams.set('agent', agent);
    history[method](history.state, '', url);
    dispatchEvent(new Event(eventName));
}
// AppShell's initial cwd validation depends on router identity; rerunning it after promotion overwrites the Session URL.
const router = {
    replace: (value: string) => navigate('replaceState', value),
    push: (value: string) => navigate('pushState', value),
    refresh: () => dispatchEvent(new Event(eventName)),
};
export function useRouter() { return router; }
