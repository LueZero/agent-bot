import { useEffect } from 'react';
import { workspaceContext } from './context';
import type { Row } from './context';
export function WorkspaceIntegration({ session, onSelectSession, onMention, onOpenFile }: {
    session: Row | null;
    onSelectSession(id: string): boolean;
    onMention(path: string, isDir: boolean): void;
    onOpenFile(path: string, name: string): void;
}) { useEffect(() => { const select = (event: Event) => {
    const id = (event as CustomEvent).detail?.id;
    if (typeof id !== 'string' || onSelectSession(id)) return;
    const context = workspaceContext();
    if (context.openSession) void context.openSession(id).catch(error => context.notify(error instanceof Error ? error.message : '無法開啟對話。'));
    else context.notify('無法切換對話，請重新整理工作區。');
}, open = (event: Event) => { const path = (event as CustomEvent).detail?.path; if (typeof path === 'string' && path.startsWith('/workspace/'))
    onOpenFile(path, path.split('/').at(-1) ?? '檔案'); }, mention = (event: Event) => onMention((event as CustomEvent).detail.path, false); addEventListener('pi-workspace:select', select); addEventListener('pi-workspace:open-file', open); addEventListener('pi-workspace:mention', mention); return () => { removeEventListener('pi-workspace:select', select); removeEventListener('pi-workspace:open-file', open); removeEventListener('pi-workspace:mention', mention); }; }, [onSelectSession, onMention, onOpenFile]); useEffect(() => {
    workspaceContext().selected?.(session?.platformSessionId ? session : null);
}, [session?.id, session?.platformSessionId, session?.platformReadOnly, session?.platformParentId]); return null; }
