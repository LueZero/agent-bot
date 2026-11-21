/**
 * InsightAnalyzer
 *
 * 協調多代理人分析流程：
 *   1. 從每個參與 Agent 的 Runner 取得對話訊息
 *   2. 建立一個臨時 session 在主 Agent Runner
 *   3. 依序送出片段分析 + 整合分析 prompt
 *   4. 刪除臨時 session（await 確保清除）
 *
 * 設計原則：
 *   - 全程只建立 1 個臨時 session（所有分析跑在同一 session）
 *   - 刪除操作 await + 記錄失敗，不再 fire-and-forget
 *   - 跨主機（remoteOrchestrator）透過代理路由處理
 *   - onProgress callback 供串流進度回傳
 */

import fetch from 'node-fetch';
import { A2A_SHARED_SECRET } from '../config.js';
import { runnerAuthHeaders } from '../utils/runner-auth.js';
import { readNodePolicy } from '../orchestrator/execution-policy.js';
import { abortTimeoutMs } from '../utils/execution-policy.js';
import type { SessionRecord } from '../types.js';
import type { AgentTranscript, InsightAnalysisResult } from './insight-types.js';

// ── Prompt 設計 ───────────────────────────────────────────────────────────

function buildPartialPrompt(agentId: string, transcript: string): string {
  return `你是一個任務分析助手。以下是代理人「${agentId}」在此次協作中的對話片段。

<transcript>
${transcript}
</transcript>

請分析並以合法 JSON 輸出，格式如下（只輸出 JSON，不加任何說明文字）：
{
  "role": "此代理人在任務中扮演的角色（一句話，20字以內）",
  "tasks_done": ["完成的具體任務，每條 30 字以內"],
  "user_prompts": ["使用者說了哪些有效的原始問法，照實引用，最多 3 條"],
  "suggested_prompts": [{ "text": "更好的問法", "why": "為什麼這樣更有效（20字以內）" }],
  "qa_patterns": [{ "situation": "遇到的情境或問題（20字以內）", "approach": "應對方式（30字以內）" }]
}`;
}

function buildConsolidatePrompt(partials: string, stats: {
  turnCount: number;
  a2aCount: number;
  inputTokens: number;
  outputTokens: number;
  totalCostUsd: number;
}): string {
  const costStr = stats.totalCostUsd > 0
    ? `$${stats.totalCostUsd.toFixed(4)} USD`
    : '（本地模型，不計費）';
  return `你是一個多代理人協作分析師。以下是各參與代理人的片段分析結果：

<partials>
${partials}
</partials>

<session_stats>
對話總輪數：${stats.turnCount}
A2A 委派次數：${stats.a2aCount}
輸入 token 合計：${stats.inputTokens.toLocaleString()}
輸出 token 合計：${stats.outputTokens.toLocaleString()}
本次對話估算成本：${costStr}
</session_stats>

請整合為最終報告，以合法 JSON 輸出（只輸出 JSON，不加任何說明文字）：
{
  "title": "整體標題，說明此次協作解決了什麼，20字以內",
  "summary": "完整描述，2-3句話，可視情況提及協作複雜度或 token 效率",
  "userPrompts": [{ "text": "使用者最有效的原始問法，去重後最多 5 條" }],
  "suggestedPrompts": [{ "text": "建議的更好問法", "why": "改進說明，20字以內" }],
  "qaPatterns": [{ "situation": "情境描述，20字以內", "approach": "應對方式，30字以內" }],
  "tags": ["最多 5 個標籤"],
  "agentsInvolved": ["所有參與的代理人 id 清單"]
}`;
}

// ── JSON 擷取 ─────────────────────────────────────────────────────────────

function extractJson(text: string): unknown {
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  if (fenceMatch) {
    try { return JSON.parse(fenceMatch[1]); } catch { /* fall through */ }
  }
  const objMatch = text.match(/\{[\s\S]*\}/);
  if (objMatch) {
    try { return JSON.parse(objMatch[0]); } catch { /* fall through */ }
  }
  return null;
}

// ── Runner 呼叫輔助 ───────────────────────────────────────────────────────

/** 從 Runner 直接取對話訊息 */
async function fetchMessagesFromRunner(endpoint: string, sessionId: string): Promise<unknown[]> {
  const resp = await fetch(
    `${endpoint}/sessions/${sessionId}/messages`,
    { headers: runnerAuthHeaders(), signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs) },
  );
  if (resp.status === 401 || resp.status === 403) throw new Error(`Runner rejected transcript request: HTTP ${resp.status}`);
  if (!resp.ok) return [];
  const data = await resp.json() as any;
  return Array.isArray(data) ? data : (data.messages ?? []);
}

/** 從遠端 Orchestrator 取對話訊息 */
async function fetchMessagesFromRemote(
  remoteOrchestrator: string,
  sessionId: string,
  userId: string,
): Promise<unknown[]> {
  const resp = await fetch(
    `${remoteOrchestrator}/api/sessions/${sessionId}/messages`,
    {
      headers: {
        'X-A2A-Secret': A2A_SHARED_SECRET,
        'X-Forwarded-User': userId,
      },
      signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs),
    },
  );
  if (resp.status === 401 || resp.status === 403) throw new Error(`Remote Orchestrator rejected transcript request: HTTP ${resp.status}`);
  if (!resp.ok) return [];
  const data = await resp.json() as any;
  return Array.isArray(data) ? data : (data.messages ?? []);
}

/**
 * 將 messages 陣列格式化為純文字逐字稿。
 * 只傳 user 的原始提問（完整）和 assistant 的最終文字回應（截短）。
 * 工具呼叫輸出不傳入——避免機敏資料洩漏且節省 context。
 */
function formatTranscript(messages: unknown[]): string {
  return (messages as any[])
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => {
      const role = m.role === 'user' ? 'User' : 'Assistant';
      let text = '';
      if (typeof m.content === 'string') {
        text = m.content;
      } else if (Array.isArray(m.content)) {
        // 只取 text 類型的區塊，跳過 tool_use / tool_result
        text = m.content
          .filter((c: any) => c.type === 'text')
          .map((c: any) => c.text as string)
          .join('');
      }
      // user 訊息完整保留；assistant 訊息截短（避免 context 爆炸）
      const limit = m.role === 'user' ? 4000 : 1500;
      return `${role}: ${text.slice(0, limit)}`;
    })
    .join('\n\n');
}

/** 在指定 Runner 建立臨時 session */
async function createTempSession(endpoint: string, sessionId: string, userId: string): Promise<void> {
  const resp = await fetch(`${endpoint}/sessions`, {
    method: 'POST',
    headers: runnerAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ sessionId, userId }),
    signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs),
  });
  if (!resp.ok) throw new Error(`Failed to create temp session: ${resp.status}`);
}

/**
 * 刪除臨時 session（await 確保執行完畢）。
 * 失敗只記錄 warn，不拋出例外（cleanup 不應影響主流程）。
 */
async function deleteTempSession(endpoint: string, sessionId: string): Promise<void> {
  try {
    const resp = await fetch(`${endpoint}/sessions/${sessionId}`, {
      method: 'DELETE',
      headers: runnerAuthHeaders(),
      // Deletion may first stop an unfinished analysis prompt.
      signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs + abortTimeoutMs(readNodePolicy())),
    });
    if (!resp.ok) {
      console.warn(`[InsightAnalyzer] Temp session DELETE returned ${resp.status} for ${sessionId}`);
    }
  } catch (err: any) {
    console.warn(`[InsightAnalyzer] Temp session DELETE failed for ${sessionId}:`, err.message);
  }
}

/** 在已存在的 session 送出同步 prompt，回傳回應文字 */
async function sendPrompt(endpoint: string, sessionId: string, prompt: string): Promise<string> {
  const resp = await fetch(`${endpoint}/sessions/${sessionId}/prompt`, {
    method: 'POST',
    headers: runnerAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ message: prompt }),
    // The Runner bounds the Run itself; allow its stop confirmation to arrive.
    signal: AbortSignal.timeout(readNodePolicy().runTimeoutMs + abortTimeoutMs(readNodePolicy())),
  });
  if (!resp.ok) throw new Error(`Prompt failed: ${resp.status}`);
  const data = await resp.json() as any;
  return data.result ?? '';
}

// ── InsightAnalyzer ───────────────────────────────────────────────────────

export type ProgressFn = (message: string) => void;

export class InsightAnalyzer {
  /**
   * 分析一個 session 的所有參與 Agent，回傳整合後的洞察結果。
   *
   * 設計：
   *   - 只建立 1 個臨時 session，所有分析 prompt 依序跑在同一 session
   *   - 刪除臨時 session 以 await 確保清除
   *   - onProgress callback 提供即時進度（供 SSE 串流）
   *
   * @param records    getAllBySessionId() 回傳的所有 SessionRecord
   * @param userId     發起分析的使用者 userId
   * @param mainRecord 主 Agent 的 SessionRecord（用來跑整合 prompt）
   * @param onProgress 進度回呼（可選，用於 SSE 串流）
   */
  async analyze(
    records: SessionRecord[],
    userId: string,
    mainRecord: SessionRecord,
    onProgress?: ProgressFn,
  ): Promise<{ result: InsightAnalysisResult; isPartial: boolean }> {
    const progress = onProgress ?? (() => {});

    // ── Step 1：並行取得所有 Agent 的對話訊息 ────────────────────────
    progress(`正在取得 ${records.length} 個代理人的對話記錄...`);

    const transcripts = await Promise.all(
      records.map(async (r): Promise<AgentTranscript | null> => {
        try {
          const messages = r.remoteOrchestrator
            ? await fetchMessagesFromRemote(r.remoteOrchestrator, r.sessionId, userId)
            : r.agentEndpoint
              ? await fetchMessagesFromRunner(r.agentEndpoint, r.sessionId)
              : [];

          if (messages.length === 0) return null;
          return {
            agentId:   r.agentId,
            text:      formatTranscript(messages),
            turnCount: r.turnCount,
          };
        } catch (err: any) {
          console.warn(`[InsightAnalyzer] Failed to fetch messages for ${r.agentId}:`, err.message);
          return null;
        }
      }),
    );

    const validTranscripts = transcripts.filter((t): t is AgentTranscript => t !== null);
    const isPartial = validTranscripts.length < records.length;

    if (validTranscripts.length === 0) {
      throw new Error('No agent transcripts available for analysis');
    }

    // ── Step 2：建立單一臨時 session ──────────────────────────────────
    const mainEndpoint = mainRecord.agentEndpoint ?? '';
    if (!mainEndpoint) throw new Error('Main agent has no endpoint configured');

    const tempId = `insight-tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    progress(`建立分析 session 中...`);

    // ── Step 3：依序對每個 Agent 做片段分析 ──────────────────────────
    const partialResults: Array<{ agentId: string; raw: string; parsed: unknown }> = [];

    try {
      // Inside try: a create that times out may still finish on the Runner, so it is deleted too.
      await createTempSession(mainEndpoint, tempId, userId);
      for (const t of validTranscripts) {
        progress(`分析 ${t.agentId} 的對話片段（${partialResults.length + 1}/${validTranscripts.length}）...`);
        try {
          const raw = await sendPrompt(mainEndpoint, tempId, buildPartialPrompt(t.agentId, t.text));
          partialResults.push({ agentId: t.agentId, raw, parsed: extractJson(raw) });
        } catch (err: any) {
          console.warn(`[InsightAnalyzer] Partial analysis failed for ${t.agentId}:`, err.message);
        }
      }

      if (partialResults.length === 0) {
        throw new Error('All partial analyses failed');
      }

      // ── Step 4：整合所有片段 ─────────────────────────────────────
      progress(`整合 ${partialResults.length} 個代理人的分析結果...`);
      const partialsText = partialResults
        .map((p) => `=== ${p.agentId} ===\n${JSON.stringify(p.parsed ?? p.raw, null, 2)}`)
        .join('\n\n');

      // 計算 token 統計（加入 consolidation prompt 讓 AI 感知效率）
      const totalInputTokens  = records.reduce((s, r) => s + (r.tokenUsage?.inputTokens  ?? 0), 0);
      const totalOutputTokens = records.reduce((s, r) => s + (r.tokenUsage?.outputTokens ?? 0), 0);
      const totalCostUsd      = records.reduce((s, r) => s + (r.tokenUsage?.totalCostUsd ?? 0), 0);
      const totalTurns        = records.reduce((s, r) => s + (r.turnCount ?? 0), 0);
      const a2aCount          = Math.max(0, records.length - 1);

      const consolidateRaw = await sendPrompt(
        mainEndpoint, tempId,
        buildConsolidatePrompt(partialsText, {
          turnCount:    totalTurns,
          a2aCount,
          inputTokens:  totalInputTokens,
          outputTokens: totalOutputTokens,
          totalCostUsd,
        }),
      );
      const parsed = extractJson(consolidateRaw) as InsightAnalysisResult | null;
      if (!parsed) throw new Error('Failed to parse consolidation result as JSON');

      const result: InsightAnalysisResult = {
        title:            parsed.title            ?? '（未命名對話）',
        summary:          parsed.summary          ?? '',
        userPrompts:      parsed.userPrompts       ?? [],
        suggestedPrompts: parsed.suggestedPrompts  ?? [],
        qaPatterns:       parsed.qaPatterns        ?? [],
        tags:             parsed.tags              ?? [],
        agentsInvolved:   parsed.agentsInvolved    ?? records.map((r) => r.agentId),
      };

      return { result, isPartial };

    } finally {
      // ── 確保臨時 session 一定被刪除（await，不 fire-and-forget）──
      progress(`清除臨時分析 session...`);
      await deleteTempSession(mainEndpoint, tempId);
    }
  }
}

