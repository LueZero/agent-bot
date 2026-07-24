export type HistoryRole = 'user' | 'assistant' | 'toolResult';

export interface HistoryContentBlock {
  id: string;
  type: string;
  contentIndex: number;
  text?: string;
  thinking?: string;
  thinkingSignature?: string;
  toolCallId?: string;
  toolName?: string;
  arguments?: unknown;
  [key: string]: unknown;
}

export interface SessionHistoryEntry {
  id: string;
  sequence: number;
  role: HistoryRole;
  content: string;
  blocks: HistoryContentBlock[];
  timestamp: string;
  sessionId: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  presentation?: 'commentary' | 'final' | 'execution';
}
