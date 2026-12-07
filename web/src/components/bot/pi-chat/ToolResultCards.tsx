import type { NativeBlock } from './wire';

function record(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

export function ToolResultCards({ content }: { content: NativeBlock[] }) {
    return content.filter(block => block.type === 'toolPresentation').map((block, index) => {
        const card = record(block.card);
        if (!card || typeof card.title !== 'string' || !card.title.trim() || card.title.length > 250
            || !Array.isArray(card.lines) || card.lines.length > 24
            || !card.lines.every((line): line is string => typeof line === 'string' && line.length <= 2000)) return null;
        const link = record(card.link);
        let url: URL | undefined;
        if (typeof link?.url === 'string' && link.url.length <= 2048) {
            try { url = new URL(link.url); } catch { /* Ignore malformed display-only links. */ }
        }
        const label = typeof link?.label === 'string' && link.label.trim() && link.label.length <= 100 ? link.label : undefined;
        return <section key={index} aria-label={card.title} className="pi-tool-result-card">
            <strong>{card.title}</strong>
            {card.lines.length > 0 && <ul>{card.lines.map((line, i) => <li key={i}>{line}</li>)}</ul>}
            {url && label && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
                && <a href={url.href} target="_blank" rel="noopener noreferrer">{label}</a>}
        </section>;
    });
}
