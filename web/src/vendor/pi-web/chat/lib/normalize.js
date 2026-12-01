import { isRecord } from "./is-record";
function streamingRawInput(block) {
    if (typeof block.rawInput === "string")
        return block.rawInput;
    if (typeof block.partialJson === "string")
        return block.partialJson;
    if (typeof block.partialArgs === "string")
        return block.partialArgs;
    const customInput = isRecord(block.customInput) ? block.customInput : null;
    const property = customInput && typeof customInput.property === "string"
        ? customInput.property
        : null;
    const args = isRecord(block.arguments) ? block.arguments : null;
    return property && args && typeof args[property] === "string"
        ? args[property]
        : undefined;
}
function normalizeToolCallBlock(block, options = {}) {
    if (!isRecord(block) || block.type !== "toolCall")
        return null;
    const normalized = {
        type: "toolCall",
        toolCallId: typeof block.toolCallId === "string" ? block.toolCallId : (typeof block.id === "string" ? block.id : ""),
        toolName: typeof block.toolName === "string" ? block.toolName : (typeof block.name === "string" ? block.name : ""),
        input: typeof block.input === "object" && block.input !== null && !Array.isArray(block.input)
            ? block.input
            : (typeof block.arguments === "object" && block.arguments !== null && !Array.isArray(block.arguments)
                ? block.arguments
                : {}),
    };
    const rawInput = options.includeStreamingRawInput ? streamingRawInput(block) : undefined;
    return rawInput === undefined ? normalized : { ...normalized, rawInput };
}
function normalizeAssistantToolCalls(msg, options = {}) {
    // Non-assistant roles (user, toolResult, bashExecution, custom) are returned
    // unchanged — only assistant messages go through tool-call field normalization.
    if (msg.role !== "assistant")
        return msg;
    const content = msg.content;
    if (!Array.isArray(content))
        return msg;
    const normalized = content.map((block) => {
        const result = normalizeToolCallBlock(block, options);
        return result ?? block;
    });
    return { ...msg, content: normalized };
}
export function normalizeToolCalls(msg) {
    return normalizeAssistantToolCalls(msg);
}
export function normalizeStreamingToolCalls(msg) {
    return normalizeAssistantToolCalls(msg, { includeStreamingRawInput: true });
}
