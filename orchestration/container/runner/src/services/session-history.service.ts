import fs from 'fs/promises';
import path from 'path';
import { SessionManager as JsonlSessionManager } from '@earendil-works/pi-coding-agent';

import { SESSIONS_DIR } from '../config.js';
import { toolFileArtifacts, toolResultPresentations } from '../utils/tool-presentation.js';
import type {
  HistoryContentBlock,
  HistoryRole,
  SessionHistoryEntry,
} from '../models/session-history.model.js';

function timestampOf(entry: any): string {
  const raw = entry?.timestamp ?? entry?.message?.timestamp;
  if (typeof raw === 'number') return new Date(raw).toISOString();
  if (typeof raw === 'string' && raw) return raw;
  return new Date(0).toISOString();
}

function contentBlocks(content: unknown, entryId: string): HistoryContentBlock[] {
  const rawBlocks = Array.isArray(content)
    ? content
    : typeof content === 'string'
      ? [{ type: 'text', text: content }]
      : [];

  return rawBlocks.map((raw, contentIndex) => {
    const block: Record<string, unknown> = raw && typeof raw === 'object'
      ? { ...(raw as Record<string, unknown>) }
      : { type: 'text', text: String(raw ?? '') };
    const type = typeof block.type === 'string' ? block.type : 'unknown';

    if (type === 'toolCall') {
      return {
        ...block,
        id: `${entryId}:${contentIndex}`,
        type,
        contentIndex,
        toolCallId: String(block.id ?? block.toolCallId ?? ''),
        toolName: String(block.name ?? block.toolName ?? ''),
        arguments: block.arguments ?? block.args ?? {},
      };
    }

    return {
      ...block,
      id: `${entryId}:${contentIndex}`,
      type,
      contentIndex,
    };
  });
}

function visibleText(blocks: HistoryContentBlock[]): string {
  return blocks
    .filter(block => block.type === 'text')
    .map(block => String(block.text ?? ''))
    .join('');
}

export function projectSessionHistory(
  entries: any[],
  sessionId: string,
): SessionHistoryEntry[] {
  const projected: SessionHistoryEntry[] = [];

  for (let sequence = 0; sequence < entries.length; sequence++) {
    const entry = entries[sequence];
    if (entry?.type !== 'message') continue;

    const message = entry.message;
    const role = message?.role as HistoryRole | undefined;
    if (role !== 'user' && role !== 'assistant' && role !== 'toolResult') continue;

    const entryId = String(entry.id ?? `${sessionId}-${sequence}`);
    const blocks = contentBlocks(message.content, entryId);
    const content = visibleText(blocks);
    const isToolError = message.isError === true || message.details?.isError === true;
    if (role === 'toolResult') {
      if (!isToolError) {
        for (const card of toolFileArtifacts(message.details)) {
          blocks.push({ id: `${entryId}:${blocks.length}`, type: 'fileArtifact', card, contentIndex: blocks.length });
        }
      }
      for (const card of toolResultPresentations(message.details, isToolError)) {
        blocks.push({ id: `${entryId}:${blocks.length}`, type: 'toolPresentation', card, contentIndex: blocks.length });
      }
    }
    // Keep tool calls, thinking and tool results even when they have no text.
    if (blocks.length === 0 && content.trim() === '') continue;

    projected.push({
      id: entryId,
      sequence,
      role,
      content,
      blocks,
      timestamp: timestampOf(entry),
      sessionId,
      ...(role === 'assistant' ? {
        presentation: content.trim()
          ? blocks.some(block => block.type === 'toolCall') ? 'commentary' as const : 'final' as const
          : 'execution' as const,
      } : {}),
      ...(role === 'toolResult' ? {
        toolCallId: String(message.toolCallId ?? ''),
        toolName: String(message.toolName ?? ''),
        isError: isToolError,
      } : {}),
    });
  }

  return projected;
}

export async function loadSessionHistory(sessionId: string): Promise<SessionHistoryEntry[]> {
  const sessionFile = path.join(SESSIONS_DIR, sessionId, `${sessionId}.jsonl`);
  try {
    await fs.access(sessionFile);
  } catch {
    return [];
  }

  const manager = JsonlSessionManager.open(sessionFile);
  return projectSessionHistory(manager.getEntries() as any[], sessionId);
}
