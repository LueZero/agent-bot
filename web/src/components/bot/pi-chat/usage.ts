import type { Row } from './context';
const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

/** Cumulative provider usage is never an estimate of the current context. */
export function nativeSessionStats(row: Row, messages: Row[], metering?: Row | null) {
  const usage = metering?.tokenUsage ?? row.tokenUsage ?? {};
  const tokens = { input: count(usage.inputTokens), output: count(usage.outputTokens), cacheRead: count(usage.cacheReadTokens), cacheWrite: count(usage.cacheWriteTokens), total: 0 };
  tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  return { sessionId: row.id, sessionFile: row.id, sessionName: row.name,
    totalMessages: messages.length, userMessages: messages.filter(message => message.role === 'user').length,
    assistantMessages: messages.filter(message => message.role === 'assistant').length,
    toolResults: messages.filter(message => message.role === 'toolResult').length,
    toolCalls: messages.reduce((total, message) => total + message.content.filter((block: Row) => block.type === 'toolCall').length, 0),
    tokens, cost: count(usage.totalCostUsd), contextUsage: contextUsage(metering?.contextUsage),
  };
}
export function contextUsage(value: Row | null | undefined) {
  if (!value || typeof value.contextWindow !== 'number' || !Number.isFinite(value.contextWindow) || value.contextWindow <= 0) return null;
  const tokens = typeof value.tokens === 'number' && Number.isFinite(value.tokens) && value.tokens >= 0 ? value.tokens : null;
  return { tokens, contextWindow: value.contextWindow, percent: tokens === null ? null : Math.min(100, tokens / value.contextWindow * 100) };
}
