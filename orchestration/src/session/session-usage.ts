import type { SessionStore } from './session-store.js';
import type { SessionRecord, TokenUsage } from '../types.js';

const fields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalCostUsd'] as const;
function normalize(value: unknown): TokenUsage {
  const source = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  return Object.fromEntries(fields.map(key => {
    const number = source[key];
    return [key, typeof number === 'number' && Number.isFinite(number) && number >= 0 ? key === 'totalCostUsd' ? number : Math.floor(number) : 0];
  })) as unknown as TokenUsage;
}

/** Billing totals and context occupancy are separate. A delegated Run records
 * its own usage, while its Session index need not have direct-prompt counters. */
export async function sessionUsage(store: SessionStore, session: SessionRecord) {
  const metadata = normalize(session.tokenUsage);
  if (session.mode !== 'delegated') return { tokenUsage: metadata, tokenUsageSource: 'session' as const };
  const totals = normalize(null);
  let reported = false;
  for (const record of await store.sessionRuns(session.sessionId, session.agentId)) {
    // Legacy shared IDs or an unrelated target must never contribute usage.
    if ((record.agentId ?? record.toAgentId) !== session.agentId || record.userId !== session.userId) continue;
    const usage = record.usage;
    if (!usage || typeof usage !== 'object' || !fields.some(key => typeof (usage as Record<string, unknown>)[key] === 'number')) continue;
    reported = true;
    const actual = normalize(usage);
    for (const key of fields) totals[key] += actual[key];
  }
  return { tokenUsage: reported ? totals : metadata, tokenUsageSource: reported ? 'runs' as const : 'session' as const };
}
