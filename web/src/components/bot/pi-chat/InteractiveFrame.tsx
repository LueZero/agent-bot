import { useState } from 'react';
function safeUrl(value: string) { try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
}
catch {
    return null;
} }
export function interactivePath(url: string) { const safe = safeUrl(url); if (!safe)
    return null; return '/workspace/.pi-links/' + btoa(String.fromCharCode(...new TextEncoder().encode(safe))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '') + '.url'; }
export const isInteractivePath = (path: string) => path.startsWith('/workspace/.pi-links/');
export function openInteractive(url: string) { const path = interactivePath(url); if (path)
    dispatchEvent(new CustomEvent('pi-workspace:open-file', { detail: { path } })); }
export function InteractiveFrame({ filePath }: {
    filePath: string;
}) { const [revision, setRevision] = useState(0); let url: string | null = null; try {
    const encoded = filePath.slice('/workspace/.pi-links/'.length).replace(/\.url$/, '').replaceAll('-', '+').replaceAll('_', '/');
    url = safeUrl(new TextDecoder().decode(Uint8Array.from(atob(encoded), c => c.charCodeAt(0))));
}
catch { } if (!url)
    return <p>網址無法開啟。</p>; return <section className="pi-interactive"><header><span>互動網站</span><button onClick={() => setRevision(value => value + 1)}>重新載入</button><a href={url} target="_blank" rel="noopener noreferrer">另開分頁 ↗</a></header><p>若網站禁止嵌入或需要登入，請另開分頁。</p><iframe key={revision} title="互動網站預覽" src={url} sandbox="allow-scripts allow-forms allow-downloads" referrerPolicy="no-referrer" allow="camera 'none'; microphone 'none'; geolocation 'none'"/></section>; }
