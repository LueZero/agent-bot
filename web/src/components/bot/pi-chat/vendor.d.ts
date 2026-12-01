declare module '*vendor/pi-web/chat/lib/sidebar-actions' {
    export function sessionMenuEntries(...args: any[]): any[];
}
declare module '*vendor/pi-web/chat/hooks/useChatAppearance' {
    export function useChatAppearance(): {
        fontSize: number;
        width: number;
        setWidth(value: number): void;
        setFontSize(value: number): void;
    };
}
declare module '*vendor/pi-web/chat/lib/draft-store' {
    export function clearDraft(id: string): void;
    export function pruneWorkspaceDrafts(ids: Set<string>): void;
}
declare module '*vendor/pi-web/chat/lib/session-view-cache' {
    export function deleteSessionViewSnapshot(id: string): void;
    export function pruneWorkspaceSessionViews(ids: Set<string>): void;
}
declare module '*vendor/pi-web/chat/hooks/useEnterSendMode' {
    export function useEnterSendMode(): string;
    export function setEnterSendMode(value: string): void;
}
declare module '*vendor/pi-web/chat/hooks/useFilesPlacement' {
    export function useFilesPlacement(): string;
    export function setFilesPlacement(value: string): void;
}
declare module '*vendor/pi-web/chat/lib/thinking-expansion-preference' {
    export function isThinkingExpandedByDefault(): boolean;
    export function setThinkingExpandedByDefault(value: boolean): void;
}
