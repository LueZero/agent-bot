import { isRecord } from "./is-record";
const SIGNATURE_FIELDS = ["thinkingSignature", "textSignature", "thoughtSignature"];
/** Provider signatures belong to model context, not browser display copies. */
export function withoutContentSignatures(block) {
    if (!isRecord(block) || !SIGNATURE_FIELDS.some((field) => Object.hasOwn(block, field)))
        return block;
    const content = { ...block };
    for (const field of SIGNATURE_FIELDS)
        delete content[field];
    return content;
}
export function withoutMessageSignatures(message) {
    if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content))
        return message;
    let changed = false;
    const content = message.content.map((block) => {
        const projected = withoutContentSignatures(block);
        changed ||= projected !== block;
        return projected;
    });
    return changed ? { ...message, content } : message;
}
