import { useContext } from 'react';
import { FileCardContext, PlatformMarkdownCode, PlatformMarkdownImage, type PlatformFileCard } from './markdown';
import { downloadNative } from './transport';
export function NativeArtifact({ card }: {
    card: PlatformFileCard;
}) { const path = '/workspace/' + card.relativePath; return <div className="pi-artifact"><div><button onClick={() => dispatchEvent(new CustomEvent('pi-workspace:open-file', { detail: { path } }))}>{card.name} ↗</button><button onClick={() => void downloadNative('/pi-native-api/files' + path + '?type=download', card.name)}>下載</button></div>{card.mimeType.startsWith('image/') && <PlatformMarkdownImage src={path} alt={card.name}/>}</div>; }
export function NativeArtifacts({ content }: {
    content?: {
        type: string;
        text?: string;
    }[];
}) { useContext(FileCardContext); const text = (content ?? []).filter(b => b.type === 'text').map(b => b.text ?? '').join('\n'), cards = [...text.matchAll(/```file-card\s*\n([\s\S]*?)\n```/g)].map(match => match[1]); return cards.length ? <div aria-label="工具產出檔案">{cards.slice(0, 16).map((card, i) => <PlatformMarkdownCode key={i}>{card}</PlatformMarkdownCode>)}</div> : null; }
