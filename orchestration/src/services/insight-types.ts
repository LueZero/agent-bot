/**
 * SessionInsight 型別定義
 *
 * 對應 session_insight 表的完整資料結構。
 */

// ── 子項目型別 ────────────────────────────────────────────────────────────

export interface UserPrompt {
  text: string;
}

export interface SuggestedPrompt {
  text: string;
  why: string;
}

export interface QaPattern {
  situation: string;
  approach: string;
}

// ── 排行榜狀態 ───────────────────────────────────────────────────────────

export type InsightStatus = 'draft' | 'private' | 'public';

// ── 完整 InsightRecord（DB 對應） ────────────────────────────────────────

export interface InsightRecord {
  id: string;
  sessionId: string;
  userId: string;
  agentsInvolved: string[];
  turnCount: number;
  a2aCount: number;
  inputTokens: number;
  outputTokens: number;
  title: string | null;
  summary: string | null;
  userPrompts: UserPrompt[];
  suggestedPrompts: SuggestedPrompt[];
  qaPatterns: QaPattern[];
  tags: string[];
  isPartial: boolean;
  helpfulVotes: number;
  status: InsightStatus;
  score: number;
  createdAt: Date;
  updatedAt: Date;
}

// ── AI 分析輸入（給各 Agent 的片段） ─────────────────────────────────────

export interface AgentTranscript {
  agentId: string;
  /** 格式化後的對話文字（user/assistant 交替） */
  text: string;
  /** 此 Agent 的 turnCount */
  turnCount: number;
}

// ── AI 分析輸出（最終整合 JSON） ─────────────────────────────────────────

export interface InsightAnalysisResult {
  title: string;
  summary: string;
  userPrompts: UserPrompt[];
  suggestedPrompts: SuggestedPrompt[];
  qaPatterns: QaPattern[];
  tags: string[];
  agentsInvolved: string[];
}

// ── 公開排行榜項目（不含使用者識別資訊） ─────────────────────────────────

export interface LeaderboardEntry {
  id: string;
  agentsInvolved: string[];
  turnCount: number;
  a2aCount: number;
  inputTokens: number;
  outputTokens: number;
  title: string;
  summary: string;
  userPrompts: UserPrompt[];
  suggestedPrompts: SuggestedPrompt[];
  qaPatterns: QaPattern[];
  tags: string[];
  helpfulVotes: number;
  score: number;
  createdAt: string;
}
