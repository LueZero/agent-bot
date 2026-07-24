import fs from 'fs/promises';
import path from 'path';
import { SessionManager as JsonlSessionManager } from '@earendil-works/pi-coding-agent';

import { SESSIONS_DIR } from '../config.js';
import type {
  ActiveContextActivity,
  LastPromptActivity,
  SessionActivityStats,
} from '../models/session-activity.model.js';

interface ActivityLimits {
  maxTurns: number;
  maxToolCalls: number;
}

function messageOf(value: unknown): Record<string, any> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const candidate = value as Record<string, any>;
  const message = candidate.type === 'message' ? candidate.message : candidate;
  return message && typeof message === 'object'
    ? message as Record<string, any>
    : undefined;
}

function toolCallCount(message: Record<string, any>): number {
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return 0;
  return message.content.filter(block =>
    block &&
    typeof block === 'object' &&
    (block as Record<string, unknown>).type === 'toolCall'
  ).length;
}

export function summarizeActiveContext(messages: unknown[]): ActiveContextActivity {
  const summary: ActiveContextActivity = {
    messageCount: messages.length,
    assistantCount: 0,
    toolCallCount: 0,
    toolResultCount: 0,
    toolErrorCount: 0,
  };

  for (const value of messages) {
    const message = messageOf(value);
    if (!message) continue;
    if (message.role === 'assistant') summary.assistantCount++;
    summary.toolCallCount += toolCallCount(message);
    if (message.role === 'toolResult') {
      summary.toolResultCount++;
      if (message.isError === true) summary.toolErrorCount++;
    }
  }
  return summary;
}

export function summarizeLastPrompt(
  branchEntries: unknown[],
  limits: ActivityLimits,
): LastPromptActivity | null {
  let lastUserIndex = -1;
  for (let index = branchEntries.length - 1; index >= 0; index--) {
    if (messageOf(branchEntries[index])?.role === 'user') {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex < 0) return null;

  const summary: LastPromptActivity = {
    turns: 0,
    toolCalls: 0,
    toolResults: 0,
    toolErrors: 0,
    maxTurns: limits.maxTurns,
    maxToolCalls: limits.maxToolCalls,
  };
  for (const value of branchEntries.slice(lastUserIndex + 1)) {
    const message = messageOf(value);
    if (!message) continue;
    if (message.role === 'assistant') summary.turns++;
    summary.toolCalls += toolCallCount(message);
    if (message.role === 'toolResult') {
      summary.toolResults++;
      if (message.isError === true) summary.toolErrors++;
    }
  }
  return summary;
}

export async function loadSessionActivity(
  sessionId: string,
  activeMessages: unknown[],
  limits: ActivityLimits,
): Promise<SessionActivityStats> {
  const activeContextActivity = summarizeActiveContext(activeMessages);
  const sessionFile = path.join(SESSIONS_DIR, sessionId, `${sessionId}.jsonl`);
  try {
    await fs.access(sessionFile);
    const manager = JsonlSessionManager.open(sessionFile);
    return {
      activeContextActivity,
      lastPromptActivity: summarizeLastPrompt(manager.getBranch() as unknown[], limits),
    };
  } catch {
    return { activeContextActivity, lastPromptActivity: null };
  }
}
