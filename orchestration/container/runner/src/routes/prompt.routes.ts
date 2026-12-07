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
import { observeUserControl } from '../services/session-observation.service.js';
import { cleanupSessionResources } from '@earendil-works/pi-ai';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { calculateContextTokens, estimateTokens } from '@earendil-works/pi-coding-agent';

import { AGENT_ID, FILE_ROOT, STORAGE_DOMAIN_ID } from '../config.js';
import { assertStorageRoot, resolveFileReferences, StorageError } from '../shared-storage.js';
import { ExecutionFailure, heartbeatMs, waitForStop } from '../utils/execution-policy.js';
import { agentLog } from '../logger.js';
import type { AgentConfig } from '../agent-config.js';
import {
  beginPromptRun,
  endPromptRun,
  getSession,
  getOrRestoreSession,
  setSessionDelegationCapability,
  setSessionAttachments,
  recalcOverheadFromSession,
  refreshModelLimits,
  type SessionEntry,
} from '../session-manager.js';
import { promptProcessingLock, promptAborters } from '../services/prompt-lock.service.js';
import { startPromptExecution, getPromptExecution, RUN_ID_PATTERN, type PromptExecution } from '../services/prompt-execution.service.js';
import { handleEvent } from '../controllers/prompt.controller.js';
import { sumUsage, appendAttachmentHint } from '../utils/content.js';
import { beginDelegationTurn } from '../tools/delegate.js';
import { emptyFinalFailure } from '../response-policy/response-finalizer.js';
import { loadSessionActivity } from '../services/session-activity.service.js';
import {
  calculateReservedContextTokens,
  LOOP_POLICY,
} from '../runtime-policy.js';
import {
  activeLeafId,
  checkPromptCapacity,
  contextExceededMessage,
  estimateFixedOverhead,
  isFinalContextOverflow,
  rollbackFailedTurn,
} from '../context-guard.js';

const OVERFLOW_ROLLED_BACK_MESSAGE = '模型 context 不足以處理本輪內容，本輪已自動從對話上下文移除；請縮短內容或改用上傳檔案後再傳送。';

function promptContextLimits(entry: SessionEntry, agentConfig: AgentConfig) {
  const session = entry.session as any;
  return {
    contextWindow: entry.agentConfig?.contextWindow || agentConfig.contextWindow || session.model?.contextWindow,
    maxTokens: entry.agentConfig?.maxTokens ?? agentConfig.maxTokens ?? session.model?.maxTokens,
    overheadTokens: entry.toolsAndSysOverhead ?? estimateFixedOverhead(session),
  };
}

/** Rejects a message that cannot fit even in an empty conversation, before it is persisted. */
function rejectOversizedPrompt(entry: SessionEntry, agentConfig: AgentConfig, sessionId: string, text: string): string | undefined {
  const capacity = checkPromptCapacity(text, promptContextLimits(entry, agentConfig));
  if (!capacity || capacity.fits) return undefined;
  agentLog('WARN', sessionId,
    `prompt:context_exceeded estimate=${capacity.messageTokens} limit=${capacity.limitTokens} context=${capacity.contextWindow}`);
  return contextExceededMessage(capacity);
}

/** Keeps a provider-side overflow from poisoning every later prompt of the Session. */
function rollbackOverflowedTurn(entry: SessionEntry, agentConfig: AgentConfig, sessionId: string, error: unknown, leafBefore: string | null): boolean {
  if (!isFinalContextOverflow(error, promptContextLimits(entry, agentConfig).contextWindow)) return false;
  try {
    const rolledBack = rollbackFailedTurn(entry.session, leafBefore);
    agentLog('WARN', sessionId, `prompt:context_overflow rolledBack=${rolledBack}`);
    return rolledBack;
  } catch (err) {
    agentLog('ERROR', sessionId, `prompt:context_overflow:rollback_failed ${(err as Error).message}`);
    return false;
  }
}

// ── Router factory ────────────────────────────────────────────────────────────

/**
 * 估算壓縮後的 context token 數。
 *
 * 壓縮後 session.messages 是重建後的精簡版（摘要 + 保留的近期訊息）。
 * 歷史 assistant 的 usage 記錄的是「生成當下」的 context fill，
 * 不代表壓縮後縮小的 context，因此不能直接用。
 * 改用 library 的 estimateTokens（對各 role 做 chars/4 估算），
 * 和 library 自身在找不到 usage 時的 fallback 一致。
 *
 * overhead 優先用 entry.toolsAndSysOverhead（從實際 provider prompt usage 反推），
 * 首次（尚無 overhead 紀錄）才 fallback 到 system prompt＋tool definitions 的估算。
 * tool definitions 本身不在 session.messages 中，但每次 LLM call 都會送入，
 * 不計入會讓估算比實際低 5000+ tokens。
 */
function estimatePostCompactionTokens(session: any, entry?: SessionEntry): number | undefined {
  try {
    const msgs: any[] = session.messages ?? [];
    if (msgs.length === 0) return undefined;
    const msgTokens = msgs.reduce((acc: number, m: any) => acc + estimateTokens(m), 0);
    const overhead = entry?.toolsAndSysOverhead ?? estimateFixedOverhead(session);
    return msgTokens + overhead;
  } catch { return undefined; }
}

export function createPromptRouter(ctx: { agentConfig: AgentConfig }): express.Router {
  const router = express.Router();

  const startExecution = async (req: express.Request, res: express.Response, sessionId: string, entry: SessionEntry, kind: 'prompt' | 'compaction' = 'prompt'): Promise<PromptExecution | undefined> => {
    promptProcessingLock.add(sessionId);
    const preparation = new AbortController();
    const close = () => preparation.abort(new Error('Client disconnected during run admission'));
    res.once('close', close);
    let execution: PromptExecution | undefined;
    try {
      await assertStorageRoot(FILE_ROOT, STORAGE_DOMAIN_ID);
      if (res.destroyed) close();
      execution = await startPromptExecution(sessionId, { ...req.body, kind }, preparation.signal);
      preparation.signal.throwIfAborted();
      entry.verifiedAccount = typeof req.body.verifiedAccount === 'string' && req.body.verifiedAccount.length <= 200
        && req.body.verifiedAccount.trim() === req.body.verifiedAccount && req.body.verifiedAccount.length > 0
        && !/[\x00-\x1f\x7f]/.test(req.body.verifiedAccount) ? req.body.verifiedAccount : undefined;
      const policy = execution.record.policy;
      entry.sm?.applyOverrides({
        httpIdleTimeoutMs: policy.modelRequestTimeoutMs,
        retry: {
          enabled: policy.modelMaxRetries > 0, maxRetries: policy.modelMaxRetries,
          baseDelayMs: policy.retryBaseDelayMs,
          provider: { timeoutMs: policy.modelRequestTimeoutMs, maxRetries: 0 },
        },
      });
      await refreshModelLimits(entry, sessionId);
      return execution;
    } catch (error) {
      if (execution) {
        try { await execution.finish('RUN_START_FAILED'); }
        catch (persistenceError) { agentLog('ERROR', sessionId, `prompt:start_record_failed ${persistenceError}`); }
      }
      promptProcessingLock.delete(sessionId);
      const message = error instanceof Error ? error.message : String(error);
      const duplicate = (error as NodeJS.ErrnoException).code === 'EEXIST';
      agentLog('ERROR', sessionId, `prompt:start_failed ${message}`);
      if (!res.destroyed) res.status(duplicate ? 409 : error instanceof StorageError ? error.status : error instanceof ExecutionFailure ? 503 : message.startsWith('Invalid') ? 400 : 500)
        .json({ error: message, code: duplicate ? 'RUN_ALREADY_EXISTS' : error instanceof StorageError ? error.code : error instanceof ExecutionFailure ? error.code : 'RUN_START_FAILED', phase: 'admission' });
      return undefined;
    } finally {
      res.off('close', close);
    }
  };

  // POST /sessions/:id/prompt/stream
  router.post('/sessions/:sessionId/prompt/stream', async (req, res) => {
    const { sessionId } = req.params;
    const entry = await getOrRestoreSession(sessionId);
    if (!entry) return res.status(404).json({ error: 'Session not found' });

    const { message } = req.body as { message: string };
    let attachments;
    try { attachments = await resolveFileReferences(FILE_ROOT, STORAGE_DOMAIN_ID, { storageDomainId: STORAGE_DOMAIN_ID, storageUserId: entry.storageUserId ?? entry.userId }, (req.body.attachments ?? []).map((file: any) => file.fileRef)); }
    catch (error: any) { return res.status(error.status ?? 400).json({ error: error.message, code: error.code ?? 'ATTACHMENT_FAILED' }); }
    if (!message) return res.status(400).json({ error: 'message required' });

    if (promptProcessingLock.has(sessionId)) {
      agentLog('WARN', sessionId, 'prompt:busy — concurrent request rejected (HTTP 409)');
      return res.status(409).json({ error: 'Session is busy', code: 'SESSION_BUSY', sessionId });
    }
    const execution = await startExecution(req, res, sessionId, entry);
    if (!execution) return;
    beginDelegationTurn(sessionId);
    setSessionDelegationCapability(
      sessionId,
      entry.mode === 'direct' ? req.get('x-delegation-capability') : undefined,
    );
    beginPromptRun(entry, message, entry.mode !== 'direct');

    entry.lastUsedAt = Date.now();
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    let terminalEvent: Record<string, unknown> | undefined;
    const send = (data: object) => {
      if ('type' in data && (data.type === 'done' || data.type === 'error')) { terminalEvent = { ...data }; return; }
      if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`);
    };
    const toolNames = new Map<string, string>();
    const turnIdx   = { v: 0 };
    const usageRef  = { v: sumUsage([]) };
    const errorRef  = { v: undefined as any };
    const runId = execution.record.runId;
    // 追蹤本輪是否發生過壓縮，壓縮後的估算 context 大小
    // 用於 done 事件的 contextInputTokens（threshold 壓縮後 lastAsst.usage 是壓縮前的舊值）
    const compactionTokensAfterRef = { v: undefined as number | undefined };
    let finished = false;
    const abortPrompt = async (reason = 'manual') => {
      if (finished) return;
      execution.markCancellation(reason);
      agentLog('WARN', sessionId, `prompt:abort reason=${reason}`);
      // AgentSession.abort() only stops the agent loop. Compaction owns a
      // separate AbortController and must be cancelled explicitly.
      try { (entry.session as any).abortCompaction?.(); } catch { /* best effort */ }
      try { await entry.session.abort(); } catch (err: any) {
        agentLog('ERROR', sessionId, `prompt:abort:error ${err.message}`);
      }
    };

    send({ ...execution.startEvent(), agentId: AGENT_ID, model: `${ctx.agentConfig.provider}/${ctx.agentConfig.model}` });

    const unsubscribe = entry.session.subscribe((event: AgentSessionEvent) => {
      execution.observe(event);

      // compaction_end：controller 只 log，route 這裡計算 tokensAfter 並 send 完整事件
      if (event.type === 'compaction_end') {
        const result   = (event as any).result;
        const errorMsg = (event as any).errorMessage as string | undefined;
        const aborted  = (event as any).aborted as boolean | undefined;
        const willRetry = (event as any).willRetry === true;
        let tokensAfter: number | undefined;
        if (!errorMsg && !aborted) {
          tokensAfter = estimatePostCompactionTokens(entry.session, entry);
          // Overflow compaction retries immediately, so its final assistant usage
          // is more accurate than this interim estimate. Threshold/manual compaction
          // has no post-compaction model usage yet and must retain the estimate.
          if (!willRetry) compactionTokensAfterRef.v = tokensAfter;
        }
        send({
          type: 'compaction_end',
          summary: result?.summary ?? '',
          tokensBefore: result?.tokensBefore ?? 0,
          tokensAfter,
          errorMessage: errorMsg,
          aborted: aborted ?? false,
          willRetry,
          sessionId,
          agentId: AGENT_ID,
        });
        return;
      }

      handleEvent(event, sessionId, turnIdx, toolNames, usageRef, errorRef, send, runId);
    });

    setSessionAttachments(sessionId, attachments);
    promptAborters.set(sessionId, abortPrompt);
    const signal = execution.attach(res, abortPrompt);
    const heartbeat = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) res.write(': heartbeat\n\n');
    }, heartbeatMs(execution.record.policy));
    try {
      signal.throwIfAborted();
      const promptText = appendAttachmentHint(message, attachments);
      const oversized = rejectOversizedPrompt(entry, ctx.agentConfig, sessionId, promptText);
      if (oversized) {
        send({ type: 'error', code: 'CONTEXT_EXCEEDED', message: oversized, sessionId, agentId: AGENT_ID });
        return;
      }
      const leafBefore = activeLeafId(entry.session);
      await entry.session.prompt(promptText);
      const overflowRolledBack = !execution.abortReason
        && rollbackOverflowedTurn(entry, ctx.agentConfig, sessionId, errorRef.v, leafBefore);
      const finalFailure = !errorRef.v ? emptyFinalFailure(entry.promptRun) : undefined;
      if (overflowRolledBack) {
        send({ type: 'error', code: 'CONTEXT_EXCEEDED', message: OVERFLOW_ROLLED_BACK_MESSAGE, sessionId, agentId: AGENT_ID });
      } else if (finalFailure) {
        agentLog('ERROR', sessionId,
          `model:empty_final_response finalizationAttempted=${finalFailure.finalization.attempted}`);
        send({ type: 'error', ...finalFailure, sessionId, agentId: AGENT_ID });
      } else if (errorRef.v && entry.promptRun?.abortReason) {
        const run = entry.promptRun;
        send({
          type: 'done', sessionId, agentId: AGENT_ID, usage: usageRef.v, paused: true,
          taskBudget: {
            mode: run.taskMode,
            turns: run.turnCount,
            maxTurns: LOOP_POLICY.maxTurnsPerPrompt,
            toolCalls: run.toolCallCount,
            maxToolCalls: LOOP_POLICY.maxToolCallsPerPrompt,
            stopReason: run.abortReason,
          },
          continuation: {
            canContinue: true,
            reason: run.abortReason,
            instruction: 'Send a new message confirming continuation. The same session history and delegated handoff remain available.',
          },
        });
      } else if (errorRef.v) {
        const errMsg = errorRef.v.errorMessage ?? (errorRef.v.stopReason === 'aborted' ? 'Request was aborted' : 'Unknown model error');
        agentLog(errorRef.v.stopReason === 'aborted' ? 'WARN' : 'ERROR', sessionId, `model:final_error ${errMsg}`);
        send({ type: 'error', code: errorRef.v.stopReason === 'aborted' ? 'ABORTED' : 'MODEL_ERROR', message: errMsg, sessionId, agentId: AGENT_ID });
      } else {
        const _sess = entry.session as any;
        const _msgs: any[] = _sess.messages ?? [];
        const _lastAsst = _msgs.filter((m: any) => m.role === 'assistant').at(-1);
        // contextWindow：本地模型優先從 agentConfig 取，雲端模型從 SDK model definition 取
        const contextWindow: number | undefined =
          entry.agentConfig?.contextWindow ||
          ctx.agentConfig.contextWindow ||
          (_sess.model?.contextWindow as number | undefined) ||
          undefined;
        // contextInputTokens 優先順序：
        //   1. compactionTokensAfterRef（本輪發生過壓縮，用估算的壓縮後 context 大小）
        //   2. Pi calculateContextTokens(lastAsst.usage)（與 SDK 壓縮門檻同口徑）
        // 不能無條件用 lastAsst usage：threshold 壓縮後 lastAsst 還是保留的舊訊息，
        // 其 usage 是壓縮前的大值，會讓進度條顯示壓縮前的高占比。
        const contextInputTokens: number | undefined =
          compactionTokensAfterRef.v ??
          (_lastAsst?.usage ? calculateContextTokens(_lastAsst.usage) : undefined);

        // 更新 toolsAndSysOverhead，供監控與壓縮後 context 估算使用。
        // 僅在「正常輪次」（無壓縮）時更新，壓縮輪次的 lastAsst 是壓縮前舊值。
        if (!compactionTokensAfterRef.v) {
          recalcOverheadFromSession(entry, _sess, sessionId);
        }

        const wasTruncated = _lastAsst?.stopReason === 'length';
        const run = entry.promptRun;
        const reservedTokens = contextWindow
          ? calculateReservedContextTokens(contextWindow, entry.agentConfig?.maxTokens ?? ctx.agentConfig.maxTokens ?? 8192)
          : undefined;
        const budgetInfo = run ? {
          taskBudget: {
            mode: run.taskMode,
            turns: run.turnCount,
            maxTurns: LOOP_POLICY.maxTurnsPerPrompt,
            toolCalls: run.toolCallCount,
            maxToolCalls: LOOP_POLICY.maxToolCallsPerPrompt,
            stopReason: run.abortReason,
          },
          contextBudget: contextWindow ? {
            contextWindow,
            usedTokens: contextInputTokens ?? 0,
            reservedTokens: reservedTokens ?? 0,
            usableTokens: Math.max(0, contextWindow - (reservedTokens ?? 0)),
          } : undefined,
          paused: Boolean(run.abortReason),
          continuation: run.abortReason ? {
            canContinue: true,
            reason: run.abortReason,
            instruction: 'Send a new message confirming continuation. The same session history and delegated handoff remain available.',
          } : undefined,
        } : {};
        if (wasTruncated) {
          agentLog('WARN', sessionId, `response:truncated contextFill=${contextInputTokens ?? '?'}/${contextWindow ?? '?'} — output limit or context headroom may have been reached`);
          send({ type: 'done', sessionId, agentId: AGENT_ID, usage: usageRef.v, contextInputTokens, contextWindow, truncated: true, ...budgetInfo });
        } else {
          send({ type: 'done', sessionId, agentId: AGENT_ID, usage: usageRef.v, contextInputTokens, contextWindow, ...budgetInfo });
        }
      }
    } catch (err: any) {
      agentLog('ERROR', sessionId, `prompt:error ${err.message}`);
      const isStale = /input item id|does not belong|connection/i.test(err.message ?? '');
      if (isStale) try { cleanupSessionResources(sessionId); } catch { /* ignore */ }
      send({ type: 'error', message: isStale ? '連線狀態已過期，請再傳送一次訊息（已自動重置）' : err.message, sessionId });
    } finally {
      finished = true;
      clearInterval(heartbeat);
      if (execution.abortReason) {
        terminalEvent = {
          type: 'error',
          code: execution.abortCode,
          message: execution.abortCode === 'CANCELLED' ? '目前工作已取消' : `工作執行逾時：${execution.abortCode}`,
          sessionId, agentId: AGENT_ID,
        };
      }
      try {
        await execution.finish(terminalEvent?.type === 'error' ? String(terminalEvent.code ?? 'MODEL_ERROR') : undefined);
      } catch (error) {
        agentLog('ERROR', sessionId, `prompt:record_failed ${error}`);
        terminalEvent = { type: 'error', code: 'RUN_STATE_FAILED', message: 'Unable to persist final run state', sessionId };
      }
      promptAborters.delete(sessionId);
      promptProcessingLock.delete(sessionId);
      setSessionDelegationCapability(sessionId);
      endPromptRun(entry);
      unsubscribe();
      if (!res.destroyed && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({ ...terminalEvent, runId, phase: execution.record.errorPhase })}\n\n`);
        res.end();
      }
    }
  });

  // POST /sessions/:id/prompt  (A2A 同步)
  router.post('/sessions/:sessionId/prompt', async (req, res) => {
    const { sessionId } = req.params;
    const entry = await getOrRestoreSession(sessionId);
    if (!entry) return res.status(404).json({ error: 'Session not found' });

    const { message } = req.body as { message: string };
    let attachments;
    try { attachments = await resolveFileReferences(FILE_ROOT, STORAGE_DOMAIN_ID, { storageDomainId: STORAGE_DOMAIN_ID, storageUserId: entry.storageUserId ?? entry.userId }, (req.body.attachments ?? []).map((file: any) => file.fileRef)); }
    catch (error: any) { return res.status(error.status ?? 400).json({ error: error.message, code: error.code ?? 'ATTACHMENT_FAILED' }); }
    if (!message) return res.status(400).json({ error: 'message required' });

    if (promptProcessingLock.has(sessionId)) {
      agentLog('WARN', sessionId, 'prompt:busy sync request rejected (HTTP 409)');
      return res.status(409).json({ error: 'Session is busy', code: 'SESSION_BUSY', sessionId });
    }
    const execution = await startExecution(req, res, sessionId, entry);
    if (!execution) return;
    beginDelegationTurn(sessionId);
    setSessionDelegationCapability(
      sessionId,
      entry.mode === 'direct' ? req.get('x-delegation-capability') : undefined,
    );
    beginPromptRun(entry, message, entry.mode !== 'direct');

    const textParts = [] as string[];
    const toolNames = new Map<string, string>();
    const turnIdx   = { v: 0 };
    const usageRef  = { v: sumUsage([]) };
    const errorRef  = { v: undefined as any };

    let delegateStatus: unknown;
    const unsubscribe = entry.session.subscribe((event: AgentSessionEvent) => {
      execution.observe(event);
      if (event.type === 'tool_execution_end' && event.toolName === 'delegate_status' && !event.isError) {
        delegateStatus = (event.result as { details?: { delegateStatus?: unknown } }).details?.delegateStatus;
      }
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta')
        textParts.push(event.assistantMessageEvent.delta);
      handleEvent(event, sessionId, turnIdx, toolNames, usageRef, errorRef);
    });

    setSessionAttachments(sessionId, attachments);
    let finished = false;
    const abortPrompt = async (reason = 'manual') => {
      if (finished) return;
      execution.markCancellation(reason);
      agentLog('WARN', sessionId, `prompt:abort reason=${reason}`);
      entry.session.abortCompaction();
      try { await entry.session.abort(); } catch (err: any) {
        agentLog('ERROR', sessionId, `prompt:abort:error ${err.message}`);
      }
    };
    promptAborters.set(sessionId, abortPrompt);
    const signal = execution.attach(res, abortPrompt);
    let resultCode: string | undefined;
    let responseStatus = 200;
    let responseBody: object = {};
    try {
      signal.throwIfAborted();
      const promptText = appendAttachmentHint(message, attachments);
      const oversized = rejectOversizedPrompt(entry, ctx.agentConfig, sessionId, promptText);
      if (oversized) {
        resultCode = 'CONTEXT_EXCEEDED';
        responseStatus = 413;
        responseBody = { error: oversized, code: resultCode, runId: execution.record.runId };
        return;
      }
      const leafBefore = activeLeafId(entry.session);
      await entry.session.prompt(promptText);
      entry.lastUsedAt = Date.now();
      if (!execution.abortReason && rollbackOverflowedTurn(entry, ctx.agentConfig, sessionId, errorRef.v, leafBefore)) {
        resultCode = 'CONTEXT_EXCEEDED';
        responseStatus = 413;
        responseBody = { error: OVERFLOW_ROLLED_BACK_MESSAGE, code: resultCode, runId: execution.record.runId, usage: usageRef.v };
        return;
      }
      const finalFailure = !errorRef.v ? emptyFinalFailure(entry.promptRun) : undefined;
      if (execution.abortReason || errorRef.v) {
        resultCode = execution.abortCode ?? 'MODEL_ERROR';
        responseStatus = 502;
        responseBody = {
          error: errorRef.v?.errorMessage ?? execution.abortReason,
          code: resultCode, runId: execution.record.runId, usage: usageRef.v,
        };
        return;
      }
      if (finalFailure) {
        resultCode = 'MODEL_ERROR';
        agentLog('ERROR', sessionId,
          `model:empty_final_response finalizationAttempted=${finalFailure.finalization.attempted}`);
        responseStatus = 502;
        responseBody = { error: finalFailure.message, ...finalFailure, usage: usageRef.v };
        return;
      }
      if (usageRef.v.inputTokens === 0 && usageRef.v.outputTokens === 0 && textParts.join('').trim().length === 0) {
        resultCode = 'LLM_UNAVAILABLE';
        const errMsg = 'AI service returned no usable response. Check model service connectivity and provider logs.';
        agentLog('ERROR', sessionId, `model:empty_response ${errMsg}`);
        responseStatus = 502;
        responseBody = { error: errMsg, code: 'LLM_UNAVAILABLE', usage: usageRef.v };
        return;
      }
      responseBody = { result: textParts.join(''), usage: usageRef.v, runId: execution.record.runId, delegateStatus };
    } catch (err: any) {
      resultCode = 'MODEL_ERROR';
      agentLog('ERROR', sessionId, `prompt:error ${err.message}`);
      responseStatus = 500;
      responseBody = { error: err.message, code: resultCode };
    } finally {
      finished = true;
      try { await execution.finish(resultCode); }
      catch (error) {
        agentLog('ERROR', sessionId, `prompt:record_failed ${error}`);
        responseStatus = 500;
        responseBody = { error: 'Unable to persist final run state', code: 'RUN_STATE_FAILED' };
      }
      promptAborters.delete(sessionId);
      promptProcessingLock.delete(sessionId);
      setSessionDelegationCapability(sessionId);
      endPromptRun(entry);
      unsubscribe();
      if (!res.destroyed && !res.writableEnded) res.status(responseStatus).json(responseBody);
    }
  });

  // POST /sessions/:id/compact/stream
  router.post('/sessions/:sessionId/compact/stream', async (req, res) => {
    const { sessionId } = req.params;
    const entry = await getOrRestoreSession(sessionId);
    if (!entry) return res.status(404).json({ error: 'Session not found' });

    const { customInstructions } = req.body as { customInstructions?: string };
    if (customInstructions !== undefined && typeof customInstructions !== 'string') return res.status(400).json({ error: 'customInstructions must be a string' });
    if (promptProcessingLock.has(sessionId)) return res.status(409).json({ error: 'Session is busy', code: 'SESSION_BUSY' });
    const execution = await startExecution(req, res, sessionId, entry, 'compaction');
    if (!execution) return;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    let terminalEvent: Record<string, unknown> | undefined;
    const send = (data: Record<string, unknown>) => {
      if (data.type === 'done' || data.type === 'error') terminalEvent = data;
      else if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`);
    };
    send({ ...execution.startEvent(), agentId: AGENT_ID });
    const abort = async (reason = 'manual') => {
      execution.markCancellation(reason);
      entry.session.abortCompaction();
      await entry.session.abort();
    };
    promptAborters.set(sessionId, abort);
    const signal = execution.attach(res, abort);
    execution.observe({ type: 'compaction_start' });
    const heartbeat = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) res.write(': heartbeat\n\n');
    }, heartbeatMs(execution.record.policy));

    const unsubscribe = entry.session.subscribe((event: AgentSessionEvent) => {
      execution.observe(event);
      if (event.type === 'compaction_start') {
        const reason = (event as any).reason ?? 'manual';
        agentLog('INFO', sessionId, `compaction:start reason=${reason}`);
        send({ type: 'compaction_start', reason, sessionId, agentId: AGENT_ID });
      }
      if (event.type === 'compaction_end') {
        const result      = (event as any).result;
        const errorMsg    = (event as any).errorMessage as string | undefined;
        const aborted     = (event as any).aborted as boolean | undefined;
        const willRetry   = (event as any).willRetry === true;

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
          willRetry,
          sessionId,
          agentId: AGENT_ID,
        });
        const ctxWindow: number | undefined =
          entry.agentConfig?.contextWindow ||
          ctx.agentConfig.contextWindow ||
          ((entry.session as any).model?.contextWindow as number | undefined) ||
          undefined;
        send(errorMsg || aborted
          ? { type: 'error', code: aborted ? 'CANCELLED' : 'COMPACTION_FAILED', message: errorMsg ?? 'Compaction cancelled', sessionId }
          : { type: 'done', sessionId, agentId: AGENT_ID, contextInputTokens: tokensAfter, contextWindow: ctxWindow });
      }
    });

    try {
      signal.throwIfAborted();
      await entry.session.compact(customInstructions);
      terminalEvent ??= { type: 'done', sessionId };
    } catch (err: any) {
      agentLog('ERROR', sessionId, `compact:error ${err.message}`);
      send({ type: 'error', code: 'COMPACTION_FAILED', message: err.message, sessionId });
    } finally {
      clearInterval(heartbeat);
      if (execution.abortCode) terminalEvent = { type: 'error', code: execution.abortCode, message: execution.abortReason, sessionId };
      try { await execution.finish(terminalEvent?.type === 'error' ? String(terminalEvent.code) : undefined); }
      catch (error) {
        agentLog('ERROR', sessionId, `compact:record_failed ${error}`);
        terminalEvent = { type: 'error', code: 'RUN_STATE_FAILED', message: 'Unable to persist final run state', sessionId };
      }
      promptAborters.delete(sessionId);
      promptProcessingLock.delete(sessionId);
      unsubscribe();
      if (!res.destroyed && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({ ...terminalEvent, runId: execution.record.runId, phase: execution.record.errorPhase })}\n\n`);
        res.end();
      }
    }
  });

  // GET /sessions/:id/stats — 回傳 context 使用量及可由 Pi session 客觀還原的活動統計
  router.get('/sessions/:sessionId/stats', async (req, res) => {
    const entry = getSession(req.params.sessionId);
    if (!entry) return res.status(404).json({ error: 'Session not found' });
    try {
      const session = entry.session as any;

      // contextWindow 取得優先順序：
      //   1. entry.agentConfig.contextWindow（本地模型；已依伺服器實際載入 context 收斂）
      //   2. agentConfig.contextWindow
      //   3. session.model?.contextWindow（SDK model 定義，適用雲端模型如 claude-3-5-sonnet = 200000）
      const contextWindow: number =
        entry.agentConfig?.contextWindow ||
        (ctx.agentConfig.contextWindow as number | undefined) ||
        (session.model?.contextWindow as number | undefined) ||
        0;

      // context fill 取值策略：
      //   A. 未壓縮 → Pi calculateContextTokens(lastAssistant.usage)
      //   B. 已壓縮 + 壓縮後有新 assistant 回應
      //      → Pi calculateContextTokens(post-compaction assistant.usage)
      //      → 判斷：assistant.timestamp > compactionSummary.timestamp
      //   C. 已壓縮 + 尚未有新回應（剛壓縮完）
      //      → estimatePostCompactionTokens（sysPrompt + messages 估算）
      //
      // B 的情境就是「重整後、已繼續對話」，這時 provider usage 已是 post-compaction 值，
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
        if (postCompactionAsst?.usage) {
          // 已有壓縮後的真實 usage → 直接用
          inputTokens = calculateContextTokens(postCompactionAsst.usage);
        } else {
          // 剛壓縮完，尚無新 assistant → 用估算（含 tool + system prompt overhead）
          inputTokens = estimatePostCompactionTokens(session, entry) ?? null;
        }
      } else {
        const lastAsst = msgs.filter((m: any) => m.role === 'assistant').at(-1);
        inputTokens = lastAsst?.usage ? calculateContextTokens(lastAsst.usage) : null;
      }

      const contextUsage = contextWindow > 0
        ? {
            tokens: inputTokens,
            contextWindow,
            percent: inputTokens !== null ? Math.min(100, (inputTokens / contextWindow) * 100) : null,
          }
        : null;
      const reservedTokens = contextWindow > 0
        ? calculateReservedContextTokens(contextWindow, entry.agentConfig?.maxTokens ?? ctx.agentConfig.maxTokens ?? 8192)
        : 0;
      const contextBudget = contextWindow > 0
        ? {
            reservedTokens,
            usableTokens: Math.max(0, contextWindow - reservedTokens),
          }
        : null;
      const activity = await loadSessionActivity(
        req.params.sessionId,
        msgs,
        {
          maxTurns: LOOP_POLICY.maxTurnsPerPrompt,
          maxToolCalls: LOOP_POLICY.maxToolCallsPerPrompt,
        },
      );

      res.json({
        sessionId: session.sessionId || req.params.sessionId,
        contextUsage,
        contextBudget,
        ...activity,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  for (const action of ['steer', 'follow-up'] as const) {
  router.post(`/sessions/:sessionId/${action}`, async (req, res) => {
    const entry = await getOrRestoreSession(req.params.sessionId);
    if (!entry) return res.status(404).json({ error: 'Session not found' });
    const { message, runId } = req.body;
    if (typeof message !== 'string' || !message.trim() || typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
      return res.status(400).json({ error: 'message and runId are required', code: 'INVALID_CONTROL' });
    }
    const execution = getPromptExecution(req.params.sessionId);
    if (!execution || execution.record.runId !== runId || execution.abortReason || execution.record.kind !== 'prompt') {
      return res.status(409).json({ error: 'Target prompt is not active', code: 'RUN_NOT_ACTIVE' });
    }
    try {
      observeUserControl(execution, action, message);
      const queued = action === 'steer' ? entry.session.steer(message) : entry.session.followUp(message);
      const confirmed = await waitForStop(queued, Math.max(1, Math.min(execution.record.policy.connectTimeoutMs, execution.record.deadlineAt - Date.now())));
      if (!confirmed) {
        agentLog('WARN', req.params.sessionId, `prompt:control_timeout action=${action} runId=${runId}`);
        return res.status(504).json({ error: 'Instruction acknowledgement timed out; do not automatically resend', code: 'CONTROL_TIMEOUT', runId });
      }
      entry.lastUsedAt = Date.now();
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });
  }

  return router;
}
