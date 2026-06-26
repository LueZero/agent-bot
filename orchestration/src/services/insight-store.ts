/**
 * InsightStore
 *
 * PostgreSQL 實作的對話洞察儲存層。
 * 對應 init-pg.sql 中的 session_insight 表。
 */

import pg from 'pg';
import { PG_CONFIG } from '../config.js';
import type {
  InsightRecord,
  InsightAnalysisResult,
  InsightStatus,
  LeaderboardEntry,
} from './insight-types.js';

const { Pool } = pg;

// ── DB Row 型別 ───────────────────────────────────────────────────────────

interface InsightRow {
  id: string;
  session_id: string;
  user_id: string;
  agents_involved: string[];
  turn_count: number;
  a2a_count: number;
  input_tokens: number;
  output_tokens: number;
  title: string | null;
  summary: string | null;
  user_prompts: unknown;
  suggested_prompts: unknown;
  qa_patterns: unknown;
  tags: string[];
  is_partial: boolean;
  helpful_votes: number;
  status: string;
  score: string;
  created_at: Date;
  updated_at: Date;
}

// ── 轉換函式 ──────────────────────────────────────────────────────────────

function rowToRecord(row: InsightRow): InsightRecord {
  return {
    id:               row.id,
    sessionId:        row.session_id,
    userId:           row.user_id,
    agentsInvolved:   row.agents_involved ?? [],
    turnCount:        row.turn_count,
    a2aCount:         row.a2a_count,
    inputTokens:      row.input_tokens,
    outputTokens:     row.output_tokens,
    title:            row.title,
    summary:          row.summary,
    userPrompts:      (row.user_prompts as any) ?? [],
    suggestedPrompts: (row.suggested_prompts as any) ?? [],
    qaPatterns:       (row.qa_patterns as any) ?? [],
    tags:             row.tags ?? [],
    isPartial:        row.is_partial,
    helpfulVotes:     row.helpful_votes,
    status:           row.status as InsightStatus,
    score:            parseFloat(row.score),
    createdAt:        row.created_at,
    updatedAt:        row.updated_at,
  };
}

// ── InsightStore ──────────────────────────────────────────────────────────

export class InsightStore {
  private pool: pg.Pool;

  constructor() {
    this.pool = new Pool(PG_CONFIG);
  }

  /** 建立或覆蓋 insight（同一 session_id 使用 UPSERT） */
  async upsert(params: {
    sessionId: string;
    userId: string;
    agentsInvolved: string[];
    turnCount: number;
    a2aCount: number;
    inputTokens: number;
    outputTokens: number;
    result: InsightAnalysisResult;
    isPartial: boolean;
  }): Promise<InsightRecord> {
    const score = this.calcScore(params.turnCount, params.a2aCount);

    const { rows } = await this.pool.query<InsightRow>(
      `INSERT INTO session_insight
         (session_id, user_id, agents_involved, turn_count, a2a_count,
          input_tokens, output_tokens, title, summary, user_prompts,
          suggested_prompts, qa_patterns, tags, is_partial, score, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'draft')
       ON CONFLICT (session_id) DO UPDATE SET
         agents_involved   = EXCLUDED.agents_involved,
         turn_count        = EXCLUDED.turn_count,
         a2a_count         = EXCLUDED.a2a_count,
         input_tokens      = EXCLUDED.input_tokens,
         output_tokens     = EXCLUDED.output_tokens,
         title             = EXCLUDED.title,
         summary           = EXCLUDED.summary,
         user_prompts      = EXCLUDED.user_prompts,
         suggested_prompts = EXCLUDED.suggested_prompts,
         qa_patterns       = EXCLUDED.qa_patterns,
         tags              = EXCLUDED.tags,
         is_partial        = EXCLUDED.is_partial,
         score             = EXCLUDED.score,
         status            = CASE
           WHEN session_insight.status = 'public' THEN 'public'
           ELSE 'draft'
         END,
         updated_at = now()
       RETURNING *`,
      [
        params.sessionId,
        params.userId,
        params.agentsInvolved,
        params.turnCount,
        params.a2aCount,
        params.inputTokens,
        params.outputTokens,
        params.result.title,
        params.result.summary,
        JSON.stringify(params.result.userPrompts),
        JSON.stringify(params.result.suggestedPrompts),
        JSON.stringify(params.result.qaPatterns),
        params.result.tags,
        params.isPartial,
        score,
      ],
    );

    return rowToRecord(rows[0]);
  }

  /** 更新公開狀態 */
  async setStatus(sessionId: string, userId: string, status: InsightStatus): Promise<InsightRecord | null> {
    const { rows } = await this.pool.query<InsightRow>(
      `UPDATE session_insight
       SET status = $1, updated_at = now()
       WHERE session_id = $2 AND user_id = $3
       RETURNING *`,
      [status, sessionId, userId],
    );
    return rows[0] ? rowToRecord(rows[0]) : null;
  }

  /** 投票 helpful +1 */
  async vote(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE session_insight SET helpful_votes = helpful_votes + 1, updated_at = now() WHERE id = $1`,
      [id],
    );
  }

  /** 取得單筆（使用者本人才能看 draft/private） */
  async get(sessionId: string, requestUserId: string): Promise<InsightRecord | null> {
    const { rows } = await this.pool.query<InsightRow>(
      `SELECT * FROM session_insight
       WHERE session_id = $1 AND (status = 'public' OR user_id = $2)`,
      [sessionId, requestUserId],
    );
    return rows[0] ? rowToRecord(rows[0]) : null;
  }

  /** 公開排行榜（分頁，依 score 降冪） */
  async leaderboard(params: {
    limit: number;
    offset: number;
    agentId?: string;
    tag?: string;
  }): Promise<{ total: number; items: LeaderboardEntry[] }> {
    const conditions: string[] = [`status = 'public'`];
    const values: unknown[] = [];

    if (params.agentId) {
      values.push(params.agentId);
      conditions.push(`$${values.length} = ANY(agents_involved)`);
    }
    if (params.tag) {
      values.push(params.tag);
      conditions.push(`$${values.length} = ANY(tags)`);
    }

    const where = `WHERE ${conditions.join(' AND ')}`;

    const countRes = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM session_insight ${where}`,
      values,
    );

    values.push(params.limit, params.offset);
    const { rows } = await this.pool.query<InsightRow>(
      `SELECT * FROM session_insight ${where}
       ORDER BY score DESC, helpful_votes DESC, created_at DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );

    return {
      total: parseInt(countRes.rows[0].count, 10),
      items: rows.map((r) => ({
        id:               r.id,
        agentsInvolved:   r.agents_involved ?? [],
        turnCount:        r.turn_count,
        a2aCount:         r.a2a_count,
        inputTokens:      r.input_tokens,
        outputTokens:     r.output_tokens,
        title:            r.title ?? '',
        summary:          r.summary ?? '',
        userPrompts:      (r.user_prompts as any) ?? [],
        suggestedPrompts: (r.suggested_prompts as any) ?? [],
        qaPatterns:       (r.qa_patterns as any) ?? [],
        tags:             r.tags ?? [],
        helpfulVotes:     r.helpful_votes,
        score:            parseFloat(r.score),
        createdAt:        r.created_at.toISOString(),
      })),
    };
  }

  close(): Promise<void> {
    return this.pool.end();
  }

  /** 分數公式：A2A 協作 > 工具呼叫 > 對話深度 */
  private calcScore(turnCount: number, a2aCount: number): number {
    return a2aCount * 5 + turnCount * 1;
  }
}
