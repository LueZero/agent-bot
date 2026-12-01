import { createContext, useContext, useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { api } from '../../../lib/api';
import { getStorage, STORAGE_KEYS } from '../../../lib/storage';
import { openInteractive, interactivePath } from './InteractiveFrame';
export interface PlatformFileCard {
    name: string;
    relativePath: string;
    mimeType: string;
    sizeBytes: number;
    downloadPath?: string;
    previewByDefault?: boolean;
}
export const FileCardContext = createContext<((card: PlatformFileCard) => ReactNode) | null>(null);
export function PlatformMarkdownCode({ children, className }: {
    children?: ReactNode;
    className?: string;
}) {
    const render = useContext(FileCardContext);
    try {
        const card = JSON.parse(String(children).trim());
        if (className?.includes('interactive-card')) {
            const url = card.url ?? card.src;
            if (typeof url === 'string' && interactivePath(url))
                return <button className="pi-artifact" onClick={() => openInteractive(url)}>{card.title ?? '開啟互動網站'} ↗</button>;
        }
        if (render && typeof card.name === 'string' && safeRelativePath(card.relativePath))
            return render({ ...card,
                mimeType: typeof card.mimeType === 'string' ? card.mimeType : 'application/octet-stream',
                sizeBytes: typeof card.sizeBytes === 'number' && Number.isFinite(card.sizeBytes) ? card.sizeBytes : 0,
                previewByDefault: String(card.mimeType).startsWith('image/') || card.previewByDefault === true,
            });
    }
    catch { /* Keep incomplete streamed cards readable until the JSON is complete. */ }
    return <pre><code>{children}</code></pre>;
}
export function remarkInteractive() { return (tree: any) => { function visit(node: any) { if (!Array.isArray(node.children))
    return; node.children = node.children.map((child: any) => { if (child.type === 'html') {
    const match = String(child.value).match(/^\s*<iframe\b[^>]*\bsrc=["']([^"']+)["'][^>]*>[\s\S]*?<\/iframe>\s*$/i), path = match && interactivePath(match[1]);
    if (path)
        return { type: 'paragraph', children: [{ type: 'link', url: path, children: [{ type: 'text', value: '開啟互動網站 ↗' }] }] };
} visit(child); return child; }); } visit(tree); }; }
function safeRelativePath(value: unknown): value is string {
    return typeof value === 'string' && !!value && !value.startsWith('/') && !value.includes('\\') && !/[\u0000-\u001f]/.test(value) && !value.split('/').some(p => p === '.' || p === '..');
}
export function PlatformMarkdownImage({ src, alt, cwd: _cwd, node: _node, ...props }: ComponentProps<'img'> & {
    cwd?: string;
    node?: unknown;
}) {
    const value = typeof src === 'string' ? src : '';
    const external = /^https?:\/\//i.test(value);
    const relative = value.startsWith('/workspace/') ? value.slice('/workspace/'.length) : value;
    const [blob, setBlob] = useState<string | null>(null);
    useEffect(() => {
        setBlob(null);
        if (external || !safeRelativePath(relative))
            return;
        const abort = new AbortController();
        let objectUrl: string | undefined;
        const token = getStorage(STORAGE_KEYS.memberToken) || getStorage(STORAGE_KEYS.apiKey, 'dev-key');
        void fetch(api.piWorkspaceDownloadUrl('', relative), { signal: abort.signal, headers: token ? { Authorization: `Bearer ${token}` } : {} })
            .then(async (response) => { if (!response.ok)
            throw Error('Image unavailable'); const bytes = await response.blob(); if (!abort.signal.aborted) {
            objectUrl = URL.createObjectURL(bytes);
            setBlob(objectUrl);
        } })
            .catch(() => { });
        return () => { abort.abort(); if (objectUrl)
            URL.revokeObjectURL(objectUrl); };
    }, [external, relative]);
    if (!external && !blob)
        return <span className="text-xs text-th-text-3">{alt || '圖片載入中…'}</span>;
    return <img {...props} src={external ? value : blob!} alt={alt ?? ''} loading="lazy" style={{ maxWidth: '100%', ...props.style }}/>;
}
