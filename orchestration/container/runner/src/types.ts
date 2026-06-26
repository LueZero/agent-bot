/** 容器 runner 使用的 AgentStreamEvent 型別（與 orchestrator 共享格式） */

export type AgentStreamEvent =
  | { type: 'text_delta'; delta: string; sessionId: string }
  | { type: 'thinking_delta'; delta: string; sessionId: string }
  | { type: 'tool_start'; toolName: string; sessionId: string }
  | { type: 'tool_end'; toolName: string; isError: boolean; sessionId: string }
  | { type: 'done'; sessionId: string; usage: TokenUsage }
  | { type: 'error'; message: string; sessionId: string };

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalCostUsd: number;
}
