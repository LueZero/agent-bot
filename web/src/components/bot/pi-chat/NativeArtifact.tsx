import { PlatformMarkdownCode, PlatformMarkdownImage, type PlatformFileCard } from './markdown';
import { downloadNative } from './transport';
export function NativeArtifact({ card }: {
    card: PlatformFileCard;
}) { const path = '/workspace/' + card.relativePath; return <div className="pi-artifact"><div><button onClick={() => dispatchEvent(new CustomEvent('pi-workspace:open-file', { detail: { path } }))}>{card.name} ↗</button><button onClick={() => void downloadNative('/pi-native-api/files' + path + '?type=download', card.name)}>下載</button></div>{card.mimeType.startsWith('image/') && <PlatformMarkdownImage src={path} alt={card.name}/>}</div>; }
export function NativeArtifacts({ content }: {
    content?: {
        type: string;
        text?: string;
        card?: unknown;
    }[];
}) {
    const cards = new Map<string, string>();
    const add = (card: unknown, json: string) => {
        if (card && typeof card === 'object' && 'relativePath' in card
            && typeof card.relativePath === 'string' && !cards.has(card.relativePath)) cards.set(card.relativePath, json);
    };
    for (const block of content ?? []) {
        if (block.type === 'fileArtifact') add(block.card, JSON.stringify(block.card));
    }
    const text = (content ?? []).filter(b => b.type === 'text').map(b => b.text ?? '').join('\n');
    for (const [, json] of text.matchAll(/```file-card\s*\n([\s\S]*?)\n```/g)) {
        try { add(JSON.parse(json), json); } catch { /* Ignore incomplete legacy cards. */ }
    }
    return cards.size ? <div aria-label="工具產出檔案">{[...cards].slice(0, 16).map(([path, card]) => <PlatformMarkdownCode key={path}>{card}</PlatformMarkdownCode>)}</div> : null;
}
