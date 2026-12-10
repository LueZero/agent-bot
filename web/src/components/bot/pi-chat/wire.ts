import type { ChatMessage, HistoryContentBlock } from '../../../lib/api';
export type NativeBlock = {
    type: string;
    [key: string]: unknown;
};
export interface NativeMessage {
    role: string;
    content: NativeBlock[];
    timestamp?: number;
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
    provider?: string;
    model?: string;
    usage?: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        cost: {
            total: number;
            input: number;
            output: number;
            cacheRead: number;
            cacheWrite: number;
        };
    };
}
export function nativeMessage(message: ChatMessage): NativeMessage {
    const source: HistoryContentBlock[] = message.blocks?.length ? message.blocks : [{ type: 'text', text: message.content, contentIndex: 0 }];
    const content: NativeBlock[] = source.map(block => {
        if (block.type === 'toolCall')
            return { type: 'toolCall', toolCallId: String(block.toolCallId ?? block.id ?? ''), toolName: String(block.toolName ?? 'tool'), input: block.arguments ?? {} };
        if (block.type === 'thinking')
            return { type: 'thinking', thinking: String(block.thinking ?? '') };
        if (block.type === 'image')
            return { type: 'image', source: block.source ?? { type: 'base64', data: block.data, media_type: block.mimeType } };
        if (message.role === 'toolResult' && block.type === 'toolPresentation')
            return { type: 'toolPresentation', card: block.card };
        if (message.role === 'toolResult' && block.type === 'fileArtifact')
            return { type: 'fileArtifact', card: block.card };
        return { type: 'text', text: String(block.text ?? '') };
    });
    return { role: message.role, content, timestamp: Date.parse(message.timestamp), toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError };
}
