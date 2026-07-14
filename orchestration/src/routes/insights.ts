/**
 * /api/sessions/:id/analyze  &  /api/leaderboard  路由
 *
 * POST   /api/sessions/:id/analyze          觸發 AI 分析（SSE 串流，含進度事件）
 * GET    /api/sessions/:id/analyze          取得已存在的 insight（含 draft）
 * POST   /api/sessions/:id/analyze/publish  更新狀態為 public / private
 * GET    /api/leaderboard                   查詢排行榜（分頁 + 篩選）
 * POST   /api/leaderboard/:id/vote          helpful +1
 *
 * SSE 事件格式（analyze 端點）：
 *   { type: 'progress', message: string }
 *   { type: 'result', data: InsightRecord }
 *   { type: 'error', message: string }
 */

import { Router } from 'express';
import { z } from 'zod';
import { getUserId } from '../middleware/auth.js';
import type { InsightStore } from '../services/insight-store.js';
import type { InsightAnalyzer } from '../services/insight-analyzer.js';
import type { SessionStore } from '../session/session-store.js';
import type { AgentRegistry } from '../orchestrator/agent-registry.js';

// ── Schema ────────────────────────────────────────────────────────────

const PublishSchema = z.object({
  status: z.enum(['public', 'private']),
});

const LeaderboardQuerySchema = z.object({
  agentId: z.string().optional(),
  tag:     z.string().optional(),
  limit:   z.coerce.number().int().min(1).max(100).default(20),
  page:    z.coerce.number().int().min(0).default(0),
});

// ── SSE helper ────────────────────────────────────────────────────────

function startSse(res: Parameters<typeof Router>[0] extends never ? never : any) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  return {
    send: (data: object) => {
      if (res.writableEnded) return;
      try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch { /* client disconnected */ }
    },
    end:  () => { if (!res.writableEnded) res.end(); },
  };
}

// ── Router factory ────────────────────────────────────────────────────

export function buildInsightsRouter(
  insightStore: InsightStore,
  analyzer: InsightAnalyzer,
  sessionStore: SessionStore,
  _agentRegistry: AgentRegistry,
) {
  const router = Router({ mergeParams: true });

  // ── POST /api/sessions/:id/analyze （SSE 串流）────────────────────
  router.post('/sessions/:id/analyze', async (req, res) => {
    const userId = getUserId(req);
    const sessionId = req.params.id;

    const primaryRecord = sessionStore.get(sessionId);
    if (!primaryRecord || (primaryRecord.userId && primaryRecord.userId !== userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const allRecords = sessionStore.getAllBySessionId(sessionId);
    if (allRecords.length === 0) {
      return res.status(404).json({ error: 'No session records found' });
    }

    const mainRecord =
      allRecords.find((r) => r.agentId === 'main') ??
      allRecords.find((r) => !!(r.agentEndpoint)) ??
      allRecords[0];

    if (!mainRecord.agentEndpoint && !mainRecord.remoteOrchestrator) {
      return res.status(503).json({ error: 'Main agent endpoint not available' });
    }

    const totalTurns  = allRecords.reduce((s, r) => s + (r.turnCount ?? 0), 0);
    const a2aCount    = allRecords.length - 1;
    const inputTokens = allRecords.reduce((s, r) => s + (r.tokenUsage?.inputTokens  ?? 0), 0);
    const outputTokens= allRecords.reduce((s, r) => s + (r.tokenUsage?.outputTokens ?? 0), 0);

    // 建立 SSE 連線並開始分析
    const sse = startSse(res);

    try {
      const { result, isPartial } = await analyzer.analyze(
        allRecords,
        userId,
        mainRecord,
        (message) => sse.send({ type: 'progress', message }),
      );

      const record = await insightStore.upsert({
        sessionId,
        userId,
        agentsInvolved: result.agentsInvolved,
        turnCount:      totalTurns,
        a2aCount,
        inputTokens,
        outputTokens,
        result,
        isPartial,
      });

      sse.send({ type: 'result', data: record });
    } catch (err: any) {
      console.error('[insights] Analysis failed:', err.message);
      sse.send({ type: 'error', message: err.message });
    } finally {
      sse.end();
    }
  });

  // ── GET /api/sessions/:id/analyze ────────────────────────────────
  router.get('/sessions/:id/analyze', async (req, res) => {
    const userId = getUserId(req);
    const record = await insightStore.get(req.params.id, userId);
    if (!record) return res.status(404).json({ error: 'Insight not found' });
    res.json(record);
  });

  // ── POST /api/sessions/:id/analyze/publish ────────────────────────
  router.post('/sessions/:id/analyze/publish', async (req, res) => {
    const userId = getUserId(req);
    const parsed = PublishSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.message });
    }

    const record = await insightStore.setStatus(req.params.id, userId, parsed.data.status);
    if (!record) return res.status(404).json({ error: 'Insight not found or access denied' });
    res.json(record);
  });

  // ── GET /api/leaderboard ──────────────────────────────────────────
  router.get('/leaderboard', async (req, res) => {
    const parsed = LeaderboardQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.message });
    }
    const { agentId, tag, limit, page } = parsed.data;

    try {
      const result = await insightStore.leaderboard({ limit, offset: page * limit, agentId, tag });
      res.json(result);
    } catch (err: any) {
      console.error('[insights] Leaderboard query failed:', err.message);
      res.status(500).json({ error: err.message });
    }
  });

  // ── POST /api/leaderboard/:id/vote ────────────────────────────────
  router.post('/leaderboard/:id/vote', async (req, res) => {
    try {
      await insightStore.vote(req.params.id);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}
