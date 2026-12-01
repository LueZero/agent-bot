import { NativeA } from "../../../../components/bot/pi-chat/Media";
import { PlatformMarkdownCode, PlatformMarkdownImage } from "../../../../components/bot/pi-chat/markdown";
"use client";
import { createContext, Fragment, memo, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import { useI18n } from "../hooks/useI18n";
import { copyText } from "../lib/clipboard";
import { resolveLocalFileLink, shouldOpenLocalFileInApp } from "../lib/file-links";
import { isExternalMarkdownHref, jumpToMarkdownFragment, markdownAppUrlTransform, markdownDocumentRehypePlugins, markdownRehypePlugins, markdownRemarkPlugins, markdownTextLayoutRemarkPlugins, markdownUrlTransform, markdownUserRemarkPlugins, normalizeDisplayMath } from "../lib/markdown";
import { parseFenceBlock, splitMarkdownBlocks } from "../lib/markdown-blocks";
import { isPlantUmlLang } from "../lib/plantuml";
import { MermaidBlock, CodeBlock } from "./MermaidBlock";
import { PlantUmlBlock } from "./PlantUmlBlock";
import { SvgBlock } from "./SvgBlock";
const MarkdownLinkContext = createContext(false);
/**
 * A display formula with a Copy button for its LaTeX, as code fences have
 * (#1380). The button sits outside KaTeX's scroller, so it stays put while a
 * wide formula scrolls; it shows on hover where there is one (app/globals.css).
 */
function MathDisplay({ source, children }) {
    const { t } = useI18n();
    const [copied, setCopied] = useState(false);
    const copy = () => {
        // A refused copy is silent: no "Copied", and the rejection is handled
        // so it never surfaces as an unhandled one (lib/clipboard.ts).
        copyText(source).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
        }, () => { });
    };
    return (<div className="markdown-math-display">
      {children}
      <button type="button" onClick={copy} className="markdown-code-action markdown-math-copy">
        {copied ? t("i18n.copied") : t("i18n.copy")}
      </button>
    </div>);
}
/** One parse; skipped while its text and renderers stay the same. */
const MarkdownBlock = memo(function MarkdownBlock({ markdown, remarkPlugins, urlTransform, rehypePlugins, components }) {
    return (<ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} urlTransform={urlTransform} components={components}>
      {markdown}
    </ReactMarkdown>);
});
/** A fenced block: a diagram's block for mermaid, svg and plantuml, else a code block. */
function renderFence(lang, code, isStreaming) {
    if (lang === "mermaid")
        return <MermaidBlock code={code} isStreaming={isStreaming} defaultPreview/>;
    if (lang === "svg")
        return <SvgBlock code={code} isStreaming={isStreaming}/>;
    if (isPlantUmlLang(lang))
        return <PlantUmlBlock code={code} lang={lang} isStreaming={isStreaming}/>;
    return <CodeBlock code={code} lang={lang} isStreaming={isStreaming}/>;
}
export const MarkdownBody = memo(function MarkdownBody({ children, className, isStreaming, cwd, onOpenFile, onNavigateLink, keepLineBreaks, keepTextLayout }) {
    const normalizedMarkdown = useMemo(() => normalizeDisplayMath(children), [children]);
    // A streaming reply grows by a few characters per chunk; parsing all of it
    // each time made a long reply quadratic. Its finished blocks keep their
    // parse and only the last is parsed again. A finished message is one block.
    const blocks = useMemo(() => (isStreaming ? splitMarkdownBlocks(normalizedMarkdown) : [normalizedMarkdown]), [isStreaming, normalizedMarkdown]);
    // Stable renderer identities keep stateful blocks mounted across message hover updates.
    const components = useMemo(() => ({
        code({ className, children, ...props }) {
            if (/language-(file-card|interactive-card)/.test(className ?? ""))
                return <PlatformMarkdownCode className={className}>{children}</PlatformMarkdownCode>;
            const lang = className?.replace("language-", "").toLowerCase() ?? "";
            const raw = String(children);
            const isBlock = className?.includes("language-") || raw.includes("\n");
            if (isBlock)
                return renderFence(lang, raw.replace(/\n$/, ""), isStreaming);
            return (<code className="markdown-inline-code" {...props}>
          {children}
        </code>);
        },
        pre({ children }) {
            return <>{children}</>;
        },
        a({ href, children, ...props }) {
            // `node` is react-markdown metadata, not a DOM attribute.
            delete props.node;
            if (onNavigateLink && href && !isExternalMarkdownHref(href)) {
                // No href: a middle-click or "Open in new tab" would load the path on the app's own URL.
                const navigate = () => onNavigateLink(href);
                return (<MarkdownLinkContext.Provider value={true}>
            <NativeA {...props} role="link" tabIndex={0} onClick={navigate} onKeyDown={(event) => {
                        if (event.key === "Enter")
                            navigate();
                    }}>
              {children}
            </NativeA>
          </MarkdownLinkContext.Provider>);
            }
            if (href?.startsWith("#")) {
                // An in-page link: never a second tab of Agent Bot.
                return (<MarkdownLinkContext.Provider value={true}>
            <NativeA href={href} {...props} onClick={jumpToMarkdownFragment}>
              {children}
            </NativeA>
          </MarkdownLinkContext.Provider>);
            }
            const fileLink = onOpenFile ? resolveLocalFileLink(href, cwd) : null;
            const openFile = onOpenFile;
            if (!fileLink || !openFile) {
                return (<MarkdownLinkContext.Provider value={true}>
            <NativeA href={href} {...props} target="_blank" rel="noopener noreferrer">
              {children}
            </NativeA>
          </MarkdownLinkContext.Provider>);
            }
            const handleClick = (event) => {
                if (!shouldOpenLocalFileInApp(event))
                    return;
                const target = event.currentTarget.getAttribute("target");
                if (target && target !== "_self")
                    return;
                event.preventDefault();
                openFile(fileLink.path, fileLink.target);
            };
            return (<MarkdownLinkContext.Provider value={true}>
          <NativeA href={href} {...props} onClick={handleClick}>
            {children}
          </NativeA>
        </MarkdownLinkContext.Provider>);
        },
        img(props) {
            return <PlatformMarkdownImage cwd={cwd} {...props}/>;
        },
        ol({ node, start, style, ...props }) {
            // An outside marker wider than the list's left padding is clipped by
            // .markdown-body's overflow-x, so the padding follows the largest number.
            const items = node?.children.filter((child) => child.type === "element" && child.tagName === "li").length ?? 0;
            const digits = String(Math.abs((start ?? 1) + Math.max(items, 1) - 1)).length;
            return <ol start={start} style={{ ...style, ["--ol-marker-digits"]: Math.max(digits, 2) }} {...props}/>;
        },
        div({ node, children, ...props }) {
            const source = node?.properties?.dataMathSource;
            if (typeof source === "string")
                return <MathDisplay source={source}>{children}</MathDisplay>;
            return <div {...props}>{children}</div>;
        },
        table({ children }) {
            // The frame draws the border; the scroller inside it fades its scrolled
            // edges, which on the bordered box would fade the border too.
            return (<div className="markdown-table-frame">
          <div className="markdown-table-wrap">
            <table>{children}</table>
          </div>
        </div>);
        },
    }), [cwd, isStreaming, onOpenFile, onNavigateLink]);
    return (<div className={["markdown-body", className].filter(Boolean).join(" ")}>
      {blocks.map((block, index) => {
            // While streaming, a block that is only a code fence skips the markdown
            // parser: a long fence grows every chunk, and parsing all of it again
            // each time was most of a streamed reply's work.
            const fence = isStreaming ? parseFenceBlock(block) : null;
            if (fence)
                return <Fragment key={index}>{renderFence(fence.lang, fence.code, true)}</Fragment>;
            return (<MarkdownBlock key={index} markdown={block} remarkPlugins={keepTextLayout ? markdownTextLayoutRemarkPlugins : keepLineBreaks ? markdownUserRemarkPlugins : markdownRemarkPlugins} urlTransform={onOpenFile ? markdownUrlTransform : markdownAppUrlTransform} rehypePlugins={onNavigateLink ? markdownDocumentRehypePlugins : markdownRehypePlugins} components={components}/>);
        })}
    </div>);
});
