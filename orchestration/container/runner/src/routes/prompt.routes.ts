/**
 * Prompt / 對話操作路由
 *
 *   POST /sessions/:id/prompt/stream   (SSE)
 *   POST /sessions/:id/prompt          (A2A 同步)
 *   POST /sessions/:id/compact/stream
 *   POST /sessions/:id/steer
 *   POST /sessions/:id/follow-up
 */

import express from 'express';
import { cleanupSessionResources } from '@earendil-works/pi-ai';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { estimateTokens } from '@earendil-works/pi-coding-agent';

import { AGENT_ID, RUNNER_PROMPT_TIMEOUT_MS } from '../config.js';
import { agentLog } from '../logger.js';
import type { AgentConfig } from '../agent-config.js';
import {
  beginPromptRun,
  endPromptRun,
  getOrRestoreSession,
  setSessionAttachments,
  recalcOverheadFromSession,
  type SessionEntry,
} from '../session-manager.js';
import { promptProcessingLock, promptAborters } from '../services/prompt-lock.service.js';
import { handleEvent } from '../controllers/prompt.controller.js';
import { sumUsage, appendAttachmentHint } from '../utils/content.js';
import { beginDelegationTurn } from '../tools/delegate.js';

// ── Router factory ────────────────────────────────────────────────────────────

/**
 * 估算壓縮後的 context token 數。
 *
 * 壓縮後 session.messages 是重建後的精簡版（摘要 + 保留的近期訊息）。
 * 歷史 assistant 的 usage.input 記錄的是「生成當下」的 context fill，
 * 不代表壓縮後縮小的 context，因此不能直接用。
 * 改用 library 的 estimateTokens（對各 role 做 chars/4 估算），
 * 和 library 自身在找不到 usage 時的 fallback 一致。
 *
 * overhead 優先用 entry.toolsAndSysOverhead（從實際 usage.input 反推的 tool + sysPrompt 總量），
 * 首次（尚無 overhead 紀錄）才 fallback 到 sysPrompt.length / 4。
 * tool definitions 本身不在 session.messages 中，但每次 LLM call 都會送入，
 * 不計入會讓估算比實際低 5000+ tokens。
 */
function estimatePostCompactionTokens(session: any, entry?: SessionEntry): number | undefined {
  try {
    const msgs: any[] = session.messages ?? [];
    if (msgs.length === 0) return undefined;
    const msgTokens = msgs.reduce((acc: number, m: any) => acc + estimateTokens(m), 0);
    // 優先用已儲存的 toolsAndSysOverhead（從實際 usage.input 反推，較準確）
    // fallback: sysPrompt.length / 4（首次估算，偏低但比沒有好）
    const sysPrompt: string = (session as any).systemPrompt ?? '';
    const overhead = entry?.toolsAndSysOverhead ?? Math.ceil(sysPrompt.length / 4);
    return msgTokens + overhead;
  } catch { return undefined; }
}

export function createPromptRouter(ctx: { agentConfig: AgentConfig }): express.Router {
  const router = express.Router();

  // POST /sessions/:id/prompt/stream
  router.post('/sessions/:sessionId/prompt/stream', async (req, res) => {
    const { sessionId } = req.params;
    const entry = await getOrRestoreSession(sessionId);
    if (!entry) return res.status(404).json({ error: 'Session not found' });

    const { message, attachments = [] } = req.body as { message: string; attachments?: any[] };
    if (!message) return res.status(400).json({ error: 'message required' });

    if (promptProcessingLock.has(sessionId)) {
      agentLog('WARN', sessionId, 'prompt:busy — concurrent request rejected (HTTP 409)');
      return res.status(409).json({ error: 'Session is busy', code: 'SESSION_BUSY', sessionId });
    }
    promptProcessingLock.add(sessionId);
    beginDelegationTurn(sessionId);
    beginPromptRun(entry, message);

    entry.lastUsedAt = Date.now();
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const send      = (data: object) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    const toolNames = new Map<string, string>();
    const turnIdx   = { v: 0 };
    const usageRef  = { v: sumUsage([]) };
    const errorRef  = { v: undefined as any };
    // 追蹤本輪是否發生過壓縮，壓縮後的估算 context 大小
    // 用於 done 事件的 contextInputTokens（threshold 壓縮後 lastAsst.usage 是壓縮前的舊值）
    const compactionTokensAfterRef = { v: undefined as number | undefined };

    send({ type: 'session_start', sessionId, agentId: AGENT_ID, model: `${ctx.agentConfig.provider}/${ctx.agentConfig.model}` });

    const unsubscribe = entry.session.subscribe((event: AgentSessionEvent) => {
      // compaction_end：controller 只 log，route 這裡計算 tokensAfter 並 send 完整事件
      if (event.type === 'compaction_end') {
        const result   = (event as any).result;
        const errorMsg = (event as any).errorMessage as string | undefined;
        const aborted  = (event as any).aborted as boolean | undefined;
        let tokensAfter: number | undefined;
        if (!errorMsg && !aborted) {
          tokensAfter = estimatePostCompactionTokens(entry.session, entry);
          compactionTokensAfterRef.v = tokensAfter;
        }
        send({
          type: 'compaction_end',
          summary: result?.summary ?? '',
          tokensBefore: result?.tokensBefore ?? 0,
          tokensAfter,
          errorMessage: errorMsg,
          aborted: aborted ?? false,
          sessionId,
          agentId: AGENT_ID,
        });
        return;
      }

      // ── Watchdog：防止 compaction 掛住導致 session.prompt() 永遠不 resolve ──────
      //
      // 問題：agent:end willRetry=false 之後，pi library 可能觸發 threshold compaction。
      // 若 compaction 的 LLM 呼叫本身也 overflow（context 已超出摘要請求所需空間），
      // pi library 會記錄 model:final_error 但 **不 emit compaction_end**，
      // 導致 session.prompt() 永遠不 resolve/reject。
      // 結果：runner SSE stream 永久 open，前台 sending=true 卡死，無法下一輪對話。
      //
      // 修正：偵測到 agent:end willRetry=false 後，用短時 watchdog 替換主逾時。
      // 若 session.prompt() 在 POST_AGENT_END_WATCHDOG_MS 內未 resolve（正常壓縮完成），
      // 強制 abort session → catch 區塊送出 error 事件 → SSE 關閉 → 前台解除卡死。
      if (event.type === 'agent_end' && !(event as any).willRetry) {
        const POST_AGENT_END_WATCHDOG_MS = 90_000; // 90s：正常壓縮 < 30s，此為安全上限
        if (timeout) clearTimeout(timeout);
        timeout = setTimeout(() => {
          if (!finished) {
            agentLog('WARN', sessionId,
              `watchdog:post_agent_end — session.prompt() still blocking ${POST_AGENT_END_WATCHDOG_MS}ms after agent:end (compaction may have hung), aborting to unblock SSE stream`);
            abortPrompt('post_agent_end_watchdog').catch(() => {});
          }
        }, POST_AGENT_END_WATCHDOG_MS);
      }

      handleEvent(event, sessionId, turnIdx, toolNames, usageRef, errorRef, send);
    });

    setSessionAttachments(sessionId, attachments);
    let finished = false;
    let timeout: NodeJS.Timeout | undefined;
    const abortPrompt = async (reason = 'manual') => {
      if (finished) return;
      agentLog('WARN', sessionId, `prompt:abort reason=${reason}`);
      try { await entry.session.abort(); } catch (err: any) {
        agentLog('ERROR', sessionId, `prompt:abort:error ${err.message}`);
      }
    };
    promptAborters.set(sessionId, abortPrompt);
    if (RUNNER_PROMPT_TIMEOUT_MS > 0) {
      timeout = setTimeout(() => {
        abortPrompt(`timeout:${RUNNER_PROMPT_TIMEOUT_MS}ms`).catch(() => {});
      }, RUNNER_PROMPT_TIMEOUT_MS);
    }
    req.on('close', () => {
      if (!finished) abortPrompt('client_closed').catch(() => {});
    });
    try {
      await entry.session.prompt(appendAttachmentHint(message, attachments));
      if (errorRef.v) {
        const errMsg = errorRef.v.errorMessage ?? (errorRef.v.stopReason === 'aborted' ? 'Request was aborted' : 'Unknown model error');
        agentLog(errorRef.v.stopReason === 'aborted' ? 'WARN' : 'ERROR', sessionId, `model:final_error ${errMsg}`);
        send({ type: 'error', code: errorRef.v.stopReason === 'aborted' ? 'ABORTED' : 'MODEL_ERROR', message: errMsg, sessionId, agentId: AGENT_ID });
      } else {
        const _sess = entry.session as any;
        const _msgs: any[] = _sess.messages ?? [];
        const _lastAsst = _msgs.filter((m: any) => m.role === 'assistant').at(-1);
        // contextWindow：本地模型優先從 agentConfig 取，雲端模型從 SDK model definition 取
        const contextWindow: number | undefined =
          ctx.agentConfig.contextWindow ||
          (_sess.model?.contextWindow as number | undefined) ||
          undefined;
        // contextInputTokens 優先順序：
        //   1. compactionTokensAfterRef（本輪發生過壓縮，用估算的壓縮後 context 大小）
        //   2. lastAsst.usage.input（正常輪次，反映這輪實際送進 LLM 的 context fill）
        // 不能無條件用 lastAsst.usage.input：threshold 壓縮後 lastAsst 還是保留的舊訊息，
        // 其 usage 是壓縮前的大值，會讓進度條顯示壓縮前的高占比。
        const contextInputTokens: number | undefined =
          compactionTokensAfterRef.v ?? _lastAsst?.usage?.input ?? undefined;

        // 更新 toolsAndSysOverhead 並同步重算 keepRecentTokens。
        // 僅在「正常輪次」（無壓縮）時更新，壓縮輪次的 lastAsst 是壓縮前舊值。
        if (!compactionTokensAfterRef.v) {
          recalcOverheadFromSession(entry, _sess, sessionId);
        }

        const wasTruncated = _lastAsst?.stopReason === 'length';
        if (wasTruncated) {
          agentLog('WARN', sessionId, `response:truncated contextFill=${contextInputTokens ?? '?'}/${contextWindow ?? '?'} — context was full, auto-compaction will run on next prompt`);
          send({ type: 'done', sessionId, agentId: AGENT_ID, usage: usageRef.v, contextInputTokens, contextWindow, truncated: true });
        } else {
          send({ type: 'done', sessionId, agentId: AGENT_ID, usage: usageRef.v, contextInputTokens, contextWindow });
        }
      }
    } catch (err: any) {
      agentLog('ERROR', sessionId, `prompt:error ${err.message}`);
      const isStale = /input item id|does not belong|connection/i.test(err.message ?? '');
      if (isStale) try { cleanupSessionResources(sessionId); } catch { /* ignore */ }
      send({ type: 'error', message: isStale ? '連線狀態已過期，請再傳送一次訊息（已自動重置）' : err.message, sessionId });
    } finally {
      finished = true;
      if (timeout) clearTimeout(timeout);
      promptAborters.delete(sessionId);
      promptProcessingLock.delete(sessionId);
      endPromptRun(entry);
      unsubscribe();
      res.end();
    }
  });

  // POST /sessions/:id/prompt  (A2A 同步)
  router.post('/sessions/:sessionId/prompt', async (req, res) => {
    const { sessionId } = req.params;
    const entry = await getOrRestoreSession(sessionId);
    if (!entry) return res.status(404).json({ error: 'Session not found' });

    const { message, attachments = [] } = req.body as { message: string; attachments?: any[] };
    if (!message) return res.status(400).json({ error: 'message required' });

    if (promptProcessingLock.has(sessionId)) {
      agentLog('WARN', sessionId, 'prompt:busy sync request rejected (HTTP 409)');
      return res.status(409).json({ error: 'Session is busy', code: 'SESSION_BUSY', sessionId });
    }
    promptProcessingLock.add(sessionId);
    beginDelegationTurn(sessionId);
    beginPromptRun(entry, message);

    const textParts = [] as string[];
    const toolNames = new Map<string, string>();
    const turnIdx   = { v: 0 };
    const usageRef  = { v: sumUsage([]) };
    const errorRef  = { v: undefined as any };

    const unsubscribe = entry.session.subscribe((event: AgentSessionEvent) => {
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta')
        textParts.push(event.assistantMessageEvent.delta);
      handleEvent(event, sessionId, turnIdx, toolNames, usageRef, errorRef);
    });

    setSessionAttachments(sessionId, attachments);
    let finished = false;
    let timeout: NodeJS.Timeout | undefined;
    const abortPrompt = async (reason = 'manual') => {
      if (finished) return;
      agentLog('WARN', sessionId, `prompt:abort reason=${reason}`);
      try { await entry.session.abort(); } catch (err: any) {
        agentLog('ERROR', sessionId, `prompt:abort:error ${err.message}`);
      }
    };
    promptAborters.set(sessionId, abortPrompt);
    if (RUNNER_PROMPT_TIMEOUT_MS > 0) {
      timeout = setTimeout(() => {
        abortPrompt(`timeout:${RUNNER_PROMPT_TIMEOUT_MS}ms`).catch(() => {});
      }, RUNNER_PROMPT_TIMEOUT_MS);
    }
    try {
      await entry.session.prompt(appendAttachmentHint(message, attachments));
      entry.lastUsedAt = Date.now();
      if (usageRef.v.inputTokens === 0 && usageRef.v.outputTokens === 0 && textParts.join('').trim().length === 0) {
        const errMsg = 'AI service returned no usable response. Check model service connectivity and provider logs.';
        agentLog('ERROR', sessionId, `model:empty_response ${errMsg}`);
        return res.status(502).json({ error: errMsg, code: 'LLM_UNAVAILABLE', usage: usageRef.v });
      }
      res.json({ result: textParts.join(''), usage: usageRef.v });
    } catch (err: any) {
      agentLog('ERROR', sessionId, `prompt:error ${err.message}`);
      res.status(500).json({ error: err.message });
    } finally {
      finished = true;
      if (timeout) clearTimeout(timeout);
      promptAborters.delete(sessionId);
      promptProcessingLock.delete(sessionId);
      endPromptRun(entry);
      unsubscribe();
    }
  });

  // POST /sessions/:id/compact/stream
  router.post('/sessions/:sessionId/compact/stream', async (req, res) => {
    const { sessionId } = req.params;
    const entry = await getOrRestoreSession(sessionId);
    if (!entry) return res.status(404).json({ error: 'Session not found' });

    const { customInstructions } = req.body as { customInstructions?: string };

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const send = (data: object) => res.write(`data: ${JSON.stringify(data)}\n\n`);

    // compact() 失敗時會先 emit compaction_end（含 errorMessage）再 throw。
    // 用此旗標避免：訂閱者已送出 done、catch 又重複送 error 造成「傳送失敗」。
    let compactionEndReceived = false;

    const unsubscribe = entry.session.subscribe((event: AgentSessionEvent) => {
      if (event.type === 'compaction_start') {
        const reason = (event as any).reason ?? 'manual';
        agentLog('INFO', sessionId, `compaction:start reason=${reason}`);
        send({ type: 'compaction_start', reason, sessionId, agentId: AGENT_ID });
      }
      if (event.type === 'compaction_end') {
        compactionEndReceived = true;
        const result      = (event as any).result;
        const errorMsg    = (event as any).errorMessage as string | undefined;
        const aborted     = (event as any).aborted as boolean | undefined;

        // 壓縮後計算新的 context fill：以重建後 messages 的內容長度估算
        // 不使用 lastAssistant.usage（是壓縮前歷史訊息的舊值，不反映壓縮後縮小的 context）
        let tokensAfter: number | undefined;
        if (!errorMsg && !aborted) {
          tokensAfter = estimatePostCompactionTokens(entry.session, entry);
        }

        agentLog(errorMsg ? 'WARN' : 'INFO', sessionId,
          `compaction:end tokensBefore=${result?.tokensBefore ?? 0} tokensAfter=${tokensAfter ?? '?'}${ errorMsg ? ` error=${errorMsg}` : '' }`);
        send({
          type: 'compaction_end',
          summary: result?.summary ?? '',
          tokensBefore: result?.tokensBefore ?? 0,
          tokensAfter,              // 壓縮後 context 大小，前台直接更新進度條
          errorMessage: errorMsg,
          aborted: aborted ?? false,
          sessionId,
          agentId: AGENT_ID,
        });
        const ctxWindow: number | undefined =
          ctx.agentConfig.contextWindow ||
          ((entry.session as any).model?.contextWindow as number | undefined) ||
          undefined;
        send({ type: 'done', sessionId, agentId: AGENT_ID, contextInputTokens: tokensAfter, contextWindow: ctxWindow });
      }
    });

    try {
      await (entry.session as any).compact(customInstructions ?? undefined);
    } catch (err: any) {
      if (!compactionEndReceived) {
        // compaction_end 從未 emit（例如 model 錯誤等前置失敗），才需額外送 error
        agentLog('ERROR', sessionId, `compact:error ${err.message}`);
        send({ type: 'error', message: err.message, sessionId });
      } else {
        // compaction_end 已 emit（含 errorMessage），不需重複回報
        agentLog('WARN', sessionId, `compact:error (already reported via compaction_end) ${err.message}`);
      }
    } finally {
      unsubscribe();
      res.end();
    }
  });

  // GET /sessions/:id/stats — 回傳當前 session 的 context 使用量（供前台切換 session 時顯示進度條）
  router.get('/sessions/:sessionId/stats', async (req, res) => {
    const entry = await getOrRestoreSession(req.params.sessionId);
    if (!entry) return res.status(404).json({ error: 'Session not found' });
    try {
      const session = entry.session as any;

      // contextWindow 取得優先順序：
      //   1. agentConfig.contextWindow（本地模型，最可靠）
      //   2. session.model?.contextWindow（SDK model 定義，適用雲端模型如 claude-3-5-sonnet = 200000）
      const contextWindow: number =
        (ctx.agentConfig.contextWindow as number | undefined) ||
        (session.model?.contextWindow as number | undefined) ||
        0;

      // context fill 取值策略：
      //   A. 未壓縮 → 最後一筆 assistant.usage.input（API 回傳的精確值）
      //   B. 已壓縮 + 壓縮後有新 assistant 回應
      //      → 壓縮後新產生的 assistant.usage.input（post-compaction 真實值）
      //      → 判斷：assistant.timestamp > compactionSummary.timestamp
      //   C. 已壓縮 + 尚未有新回應（剛壓縮完）
      //      → estimatePostCompactionTokens（sysPrompt + messages 估算）
      //
      // B 的情境就是「重整後、已繼續對話」，這時 usage.input 已是正確的 post-compaction 值，
      // 不應再用估算（否則會顯示比真實值低很多）。
      const msgs: any[] = session.messages ?? [];
      const isCompacted = msgs[0]?.role === 'compactionSummary';
      let inputTokens: number | null;
      if (isCompacted) {
        const compactionTs: number = msgs[0]?.timestamp ?? 0;
        // 找壓縮後產生的第一筆（最新的）assistant message
        const postCompactionAsst = msgs
          .filter((m: any) => m.role === 'assistant' && (m.timestamp ?? 0) > compactionTs)
          .at(-1);
        if (postCompactionAsst?.usage?.input) {
          // 已有壓縮後的真實 usage → 直接用
          inputTokens = postCompactionAsst.usage.input;
        } else {
          // 剛壓縮完，尚無新 assistant → 用估算（含 tool + system prompt overhead）
          inputTokens = estimatePostCompactionTokens(session, entry) ?? null;
        }
      } else {
        const lastAsst = msgs.filter((m: any) => m.role === 'assistant').at(-1);
        inputTokens = lastAsst?.usage?.input ?? null;
      }

      const contextUsage = contextWindow > 0
        ? {
            tokens: inputTokens,
            contextWindow,
            percent: inputTokens !== null ? Math.min(100, (inputTokens / contextWindow) * 100) : null,
          }
        : null;

      res.json({ sessionId: session.sessionId || req.params.sessionId, contextUsage });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /sessions/:id/steer
  router.post('/sessions/:sessionId/steer', async (req, res) => {
    const entry = await getOrRestoreSession(req.params.sessionId);
    if (!entry) return res.status(404).json({ error: 'Session not found' });
    try {
      await entry.session.steer(req.body.message);
      entry.lastUsedAt = Date.now();
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // POST /sessions/:id/follow-up
  router.post('/sessions/:sessionId/follow-up', async (req, res) => {
    const entry = await getOrRestoreSession(req.params.sessionId);
    if (!entry) return res.status(404).json({ error: 'Session not found' });
    try {
      await entry.session.followUp(req.body.message);
      entry.lastUsedAt = Date.now();
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  return router;
}
