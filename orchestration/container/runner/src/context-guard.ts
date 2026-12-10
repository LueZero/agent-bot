/**
 * Single-message context guard.
 *
 * Pi compaction can only summarise earlier history: a user message that is by itself
 * larger than the model context is persisted before the provider rejects it, and every
 * later prompt replays it and fails again. The Runner therefore rejects obviously
 * oversized messages before `session.prompt()`, and rolls a failed turn back off the
 * active branch when the provider still reports a context overflow.
 */
import { isContextOverflow } from '@earendil-works/pi-ai';
import { estimateTokens } from '@earendil-works/pi-coding-agent';

export const CONTEXT_OVERFLOW_ROLLBACK_LABEL = 'context-overflow-rolled-back';

/** Pi 1.8 transcripts include system/tool updates; these are already counted in fixed overhead. */
export function estimateConversationTokens(messages: readonly Parameters<typeof estimateTokens>[0][]): number {
  return messages.reduce((total, message) => total + (message.role === 'system' ? 0 : estimateTokens(message)), 0);
}

// CJK, Hangul, Kana and full-width forms are roughly one token per character for the
// supported local tokenizers; other text uses Pi's chars/4 heuristic.
const WIDE_CHARS = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]/gu;

export function estimateTextTokens(text: string): number {
  let wide = 0;
  let wideUnits = 0;
  for (const match of text.matchAll(WIDE_CHARS)) {
    wide++;
    wideUnits += match[0].length;
  }
  return wide + Math.ceil((text.length - wideUnits) / 4);
}

export interface PromptCapacity {
  fits: boolean;
  messageTokens: number;
  limitTokens: number;
  contextWindow: number;
}

/**
 * A message fits when it, the fixed system/tool overhead and one full model response
 * can share the context. History is excluded because compaction can still reduce it.
 */
export function checkPromptCapacity(
  text: string,
  limits: { contextWindow?: number; maxTokens?: number; overheadTokens?: number },
): PromptCapacity | undefined {
  const contextWindow = limits.contextWindow ?? 0;
  if (contextWindow <= 0) return undefined;
  const output = Math.max(0, limits.maxTokens ?? 0);
  const overhead = Math.min(Math.max(0, limits.overheadTokens ?? 0), Math.floor(contextWindow / 2));
  const limitTokens = Math.max(0, contextWindow - output - overhead);
  const messageTokens = estimateTextTokens(text);
  return { fits: messageTokens <= limitTokens, messageTokens, limitTokens, contextWindow };
}

/**
 * Tokens sent with every request besides the conversation: system prompt plus tool
 * definitions. Used until the provider usage of a real prompt gives a measured value;
 * tool schemas alone are several thousand tokens and are not part of the system prompt.
 */
export function estimateFixedOverhead(session: any): number {
  let tokens = estimateTextTokens(String(session?.systemPrompt ?? ''));
  const tools: any[] = session?.agent?.state?.tools ?? [];
  for (const tool of tools) {
    try {
      tokens += estimateTextTokens(JSON.stringify({ name: tool?.name, description: tool?.description, parameters: tool?.parameters }));
    } catch { /* unserialisable schema: skip */ }
  }
  return tokens;
}

export function contextExceededMessage(capacity: PromptCapacity): string {
  return `訊息過長：估計約 ${capacity.messageTokens} tokens，超過模型單則可用上限約 ${capacity.limitTokens} tokens`
    + `（context ${capacity.contextWindow}）。請縮短內容，或將資料改為上傳檔案後再請代理人讀取。`;
}

export function isFinalContextOverflow(errorMessage: unknown, contextWindow?: number): boolean {
  if (!errorMessage || typeof errorMessage !== 'object') return false;
  const message = errorMessage as { role?: string; stopReason?: string };
  if (message.stopReason !== 'error') return false;
  return isContextOverflow({ role: 'assistant', ...message } as any, contextWindow);
}

export function activeLeafId(session: any): string | null {
  return session?.sessionManager?.getLeafId?.() ?? null;
}

/**
 * Move the active leaf back to where the failed turn started and persist that choice with
 * a label entry. Abandoned entries stay in the JSONL for audit but leave the model context.
 */
export function rollbackFailedTurn(session: any, leafBefore: string | null): boolean {
  const manager = session?.sessionManager;
  if (!manager || manager.getLeafId() === leafBefore) return false;
  const branch: Array<{ id: string }> = manager.getBranch();
  const start = leafBefore === null ? -1 : branch.findIndex(entry => entry.id === leafBefore);
  if (leafBefore !== null && start < 0) return false;
  const firstNew = branch[start + 1];
  if (!firstNew) return false;
  if (leafBefore === null) manager.resetLeaf();
  else manager.branch(leafBefore);
  manager.appendLabelChange(firstNew.id, CONTEXT_OVERFLOW_ROLLBACK_LABEL);
  session.agent.state.messages = manager.buildSessionContext().messages;
  return true;
}
