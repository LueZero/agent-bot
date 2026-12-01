function extractMessageText(message) {
    const content = message.content;
    if (typeof content === "string")
        return content;
    if (!Array.isArray(content))
        return "";
    return content
        .map((block) => block && typeof block === "object"
        && block.type === "text"
        && typeof block.text === "string"
        ? block.text
        : "")
        .filter(Boolean)
        .join("\n");
}
function imageSignature(block) {
    if (!block || typeof block !== "object" || block.type !== "image")
        return "";
    const source = block.source;
    if (source && typeof source === "object") {
        const src = source;
        return [
            src.type === "url" ? "url" : "base64",
            typeof src.media_type === "string" ? src.media_type : "",
            typeof src.data === "string" ? src.data : "",
            typeof src.url === "string" ? src.url : "",
        ].join(":");
    }
    const flat = block;
    return [
        "base64",
        typeof flat.mimeType === "string" ? flat.mimeType : "",
        typeof flat.data === "string" ? flat.data : "",
        "",
    ].join(":");
}
export function userMessageKey(message) {
    const content = message.content;
    if (typeof content === "string")
        return JSON.stringify({ text: content, images: [] });
    if (!Array.isArray(content))
        return JSON.stringify({ text: "", images: [] });
    return JSON.stringify({
        text: extractMessageText(message),
        images: content.map(imageSignature).filter(Boolean),
    });
}
