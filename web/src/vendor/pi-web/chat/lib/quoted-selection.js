/** Selected text as a Markdown blockquote, then a blank line to type after. */
export function buildQuotedSelection(text) {
    const quote = text.trim().split("\n").map((line) => `> ${line}`).join("\n");
    return `${quote}\n\n`;
}
/** What goes before a quote inserted after `before`, so the quote starts a paragraph of its own. */
export function quoteSeparator(before) {
    if (!before.trim() || before.endsWith("\n\n"))
        return "";
    return before.endsWith("\n") ? "\n" : "\n\n";
}
