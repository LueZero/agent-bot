import { useEffect, useLayoutEffect, useSyncExternalStore, type ReactNode } from 'react';
import { useChatAppearance } from '../../../vendor/pi-web/chat/hooks/useChatAppearance';
import { runtimeStatus, subscribeRuntimeStatus } from './runtime';
import { I18nProvider, useI18n } from './upstream';
import { FileCardContext, type PlatformFileCard } from './markdown';
import { setChatStorageScope } from './storage';
import '../../../vendor/pi-web/chat/chat.css';
import 'katex/dist/katex.min.css';
import './chat.css';
export function RuntimeStatus({ userId }: { userId: string }) {
    const runtime = useSyncExternalStore(subscribeRuntimeStatus, () => runtimeStatus(userId, new URLSearchParams(location.search).get('session')));
    if (!runtime || runtime.id !== new URLSearchParams(location.search).get('session')) return null;
    const text = runtime.state === 'cancelling' ? '正在取消，等待執行端確認停止後才能開始下一次工作。'
        : runtime.state === 'unknown' ? '執行狀態尚未確認，暫停傳送新工作；系統只查詢狀態，不會重送。' : '';
    return text ? <aside className="pi-workspace-notice" role="status">{text}</aside> : null;
}
function Locale() { const { setLocale } = useI18n(); useEffect(() => setLocale('zh-TW'), [setLocale]); return null; }
function Appearance() {
    const { width, fontSize } = useChatAppearance();
    useLayoutEffect(() => {
        const root = document.querySelector<HTMLElement>('.pi-workspace-page');
        root?.style.setProperty('--chat-content-max-width', `${width}px`);
        root?.style.setProperty('--chat-content-font-size', `${fontSize}px`);
    }, [width, fontSize]);
    return null;
}
export function PiChatProvider({ userId, renderFileCard, children }: {
    userId: string;
    renderFileCard(card: PlatformFileCard): ReactNode;
    children: ReactNode;
}) {
    setChatStorageScope(userId);
    return <I18nProvider><Locale /><Appearance /><FileCardContext.Provider value={renderFileCard}>{children}</FileCardContext.Provider></I18nProvider>;
}
