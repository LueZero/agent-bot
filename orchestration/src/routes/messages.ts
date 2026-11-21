/**
 * /api/messages 路由
 *
 * POST /api/messages/send       傳送訊息給代理人，SSE 串流回應
 * POST /api/messages/steer      傳送 steering 訊息（同步等待）
 * POST /api/messages/follow-up  傳送 follow-up 訊息
 *
 * 串流格式：Server-Sent Events (SSE)，每行為 AgentStreamEvent JSON
 */

import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import fetch from 'node-fetch';
import { getUserId } from '../middleware/auth.js';
import { A2A_SHARED_SECRET } from '../config.js';
import { eventLog } from '../logger.js';
import type { SessionStore } from '../session/session-store.js';
import { sharedContainerPath, type FileService } from '../files/file-service.js';
import type { SessionRecord } from '../types.js';
import { rejectClosedSession } from './sessions.js';
import { issueDelegationCapability } from '../orchestrator/delegation-capability.js';
import { runnerAuthHeaders } from '../utils/runner-auth.js';
import { nanoid } from 'nanoid';
import type { Readable } from 'node:stream';
import { consumeSSE, StreamFailure } from '../utils/sse.js';
import { failureCode, fetchWithHeaderTimeout, requestLifecycle, RUN_ID_PATTERN } from '../utils/request-lifecycle.js';
import { withExecutionPolicy, requestPolicy, policyForRun } from '../orchestrator/execution-policy.js';
import { abortTimeoutMs, heartbeatMs, restrictPolicy, policyRevision, clientBudgets } from '../utils/execution-policy.js';

/** session 所有權檢查：userid 不存在 = 將被 init() 就路過濰的舊 session，拒絕存取（不再用 undefined=allow 遏輯） */
function sessionBelongsTo(sessionUserId: string | undefined, requestUserId: string): boolean {
  if (!sessionUserId) return false; // 無 userId 的 session 不應存在（init 會过濰）
  return sessionUserId === requestUserId;
}

const SendMessageSchema = z.object({
  sessionId: z.string().min(1),
  message: z.string().min(1),
  attachmentIds: z.array(z.string()).optional(),
  modelOverride: z.string().optional(),
  /** 如果指定的 agentId 是 participant，則路由到該 participant 的 endpoint */
  agentId: z.string().optional(),
  runId: z.string().regex(RUN_ID_PATTERN).optional(),
  deadlineAt: z.number().int().positive().optional(),
  customInstructions: z.string().optional(),
});

const SteerSchema = z.object({
  runId: z.string().regex(RUN_ID_PATTERN),
  sessionId: z.string().min(1),
  message: z.string().min(1),
  agentId: z.string().optional(),
});

const AbortSchema = z.object({
  sessionId: z.string().min(1),
  agentId: z.string().optional(),
  reason: z.string().optional(),
  runId: z.string().regex(RUN_ID_PATTERN),
});

function getTargetSession(
  sessionStore: SessionStore,
  primarySession: SessionRecord,
  requestAgentId?: string,
): SessionRecord | undefined {
  return requestAgentId && requestAgentId !== primarySession.agentId
    ? sessionStore.getByAgent(primarySession.sessionId, requestAgentId)
    : primarySession;
}

function getRemoteAgentId(req: import('express').Request, targetSession: SessionRecord): string {
  const agentRegistry = (req.app as any)._agentRegistry as {
    get(id: string): { remoteAgentId?: string } | undefined;
  } | undefined;
  return agentRegistry?.get(targetSession.agentId)?.remoteAgentId ?? targetSession.agentId;
}

// 從 node-fetch Response 的 SSE body 管道到 Express Response
// 並自動注入 agentId 到每個事件
async function pipeSSE(
  agentResp: Awaited<ReturnType<typeof fetch>>,
  sessionId: string,
  res: import('express').Response,
  sessionStore: SessionStore,
  req: import('express').Request,
  agentId?: string,
) {
  if (!agentResp.ok) throw new StreamFailure(agentResp.status === 409 ? 'SESSION_BUSY' : 'TARGET_ERROR', await agentResp.text());
  if (!agentResp.body) throw new StreamFailure('STREAM_INCOMPLETE', 'Missing agent response stream');
  let terminal: Record<string, unknown> | undefined;
  let recordedRunId: string | undefined;

  // 安全寫入：client 斷線（writableEnded）或底層 socket 錯誤時靜默忽略
  const safeSend = (line: string) => {
    if (!res.destroyed && !res.writableEnded) res.write(line);
  };

  await consumeSSE(agentResp.body as Readable, async evt => {
          if (evt.type === 'session_start' && typeof evt.runId === 'string' && evt.policy) {
            const policy = restrictPolicy(requestPolicy(res), evt.policy);
            evt.client = clientBudgets(requestPolicy(res));
            await sessionStore.recordRun?.(sessionId, evt.runId, {
              ...evt, status: 'running', policy, policyRevision: policyRevision(policy),
            });
            recordedRunId = evt.runId;
          }
          // 注入 agentId（若事件本身沒有提供）
          const enriched = agentId && !(evt as any).agentId
            ? { ...evt, agentId }
            : evt;
          if (evt.type === 'done' || evt.type === 'error') terminal = enriched;
          else safeSend(`data: ${JSON.stringify(enriched)}\n\n`);
          if (evt.type === 'done' && (evt as any).usage) {
            sessionStore.updateUsage(sessionId, agentId ?? '', (evt as any).usage).catch(() => {});
            // LLM 服務無回應時 runner 靜默回傳 in=0 out=0
            // 偵測此狀況並補發 error 事件，讓前端顯示明確錯誤訊息
            const usage = (evt as any).usage as { inputTokens?: number; outputTokens?: number };
            if ((usage.inputTokens ?? 0) === 0 && (usage.outputTokens ?? 0) === 0) {
              terminal = { type: 'error', code: 'LLM_UNAVAILABLE', message: 'AI 服務暫時無法連線，請稍後再試', sessionId };
            }
            // 注入 context_usage 事件（讓前端顯示 context 用量進度條）
            // 從 AgentRegistry 取得該代理人的 contextWindow 設定
            const agentReg = (req.app as any)._agentRegistry as { get(id: string): { contextWindow?: number } | undefined } | undefined;
            const ctxWindow = (evt as any).contextWindow
              ?? (agentId ? (agentReg?.get(agentId)?.contextWindow ?? 0) : 0);
            // Current context fill is not cumulative request usage. The runner sends
            // the authoritative value after compaction/overhead reconciliation.
            const ctxTokens = (evt as any).contextInputTokens ?? 0;
            if (ctxWindow > 0 && ctxTokens > 0) {
              const ctxPercent = Math.min(100, Math.round((ctxTokens / ctxWindow) * 100));
              safeSend(`data: ${JSON.stringify({ type: 'context_usage', tokens: ctxTokens, contextWindow: ctxWindow, percent: ctxPercent, sessionId })}\n\n`);
            }
          }
  });
  if (terminal && recordedRunId) {
    await sessionStore.finishRun?.(sessionId, recordedRunId, terminal.type === 'done'
      ? { status: 'done' }
      : { status: 'error', errorCode: String(terminal.code ?? 'MODEL_ERROR'), errorMessage: String(terminal.message ?? '') })
      .catch(error => eventLog.error('run:record', `${sessionId}/${recordedRunId}: ${String(error)}`));
  }
  if (terminal) safeSend(`data: ${JSON.stringify(terminal)}\n\n`);
}

export function buildMessagesRouter(
  sessionStore: SessionStore,
  fileService: FileService,
) {
  const router = Router();

  /**
   * POST /api/messages/send
   * 轉發到 agent endpoint 的 /sessions/:id/prompt/stream，回傳 SSE 串流
   */
  const forwardInteractive = (kind: 'prompt' | 'compaction'): RequestHandler => async (req, res) => {
    const userId = getUserId(req);
    const parsed = SendMessageSchema.safeParse(kind === 'compaction' ? { ...req.body, message: 'Compact context' } : req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.message });
    }

    const { sessionId, message, attachmentIds, modelOverride, agentId: requestAgentId } = parsed.data;

    const session = sessionStore.get(sessionId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // 若請求指定了 agentId，使用 getByAgent 尋找對應記錄（委派子 session 有自己的 SessionRecord）
    const targetSession = getTargetSession(sessionStore, session, requestAgentId);
    if (!targetSession || !sessionBelongsTo(targetSession.userId, userId)) {
      return res.status(404).json({ error: `Session participant not found: ${requestAgentId}` });
    }
    if (targetSession.mode !== 'direct' || targetSession.legacySharedSession) {
      return res.status(403).json({ error: 'Delegated sessions are read-only' });
    }
    if (rejectClosedSession(targetSession, res)) return;
    const effectiveEndpoint = targetSession.agentEndpoint;
    const effectiveAgentId = targetSession.agentId;
    const remoteAgentId = getRemoteAgentId(req, targetSession);
    const runId = parsed.data.runId ?? nanoid();
    const policy = requestPolicy(res);
    const deadlineAt = Math.min(parsed.data.deadlineAt ?? Infinity, Date.now() + policy.runTimeoutMs, kind === 'compaction' ? Date.now() + policy.compactionTimeoutMs : Infinity);
    const lifetime = requestLifecycle(res, deadlineAt);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Run-Id', runId);
    res.flushHeaders();

    const remote = targetSession.remoteOrchestrator;
    const base = remote ?? effectiveEndpoint;
    const headers = remote
      ? { 'Content-Type': 'application/json', 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId }
      : runnerAuthHeaders({
          'Content-Type': 'application/json',
          'X-Delegation-Capability': issueDelegationCapability({ sessionId, agentId: effectiveAgentId, userId, runId, deadlineAt }),
        });
    const heartbeat = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) res.write(': heartbeat\n\n');
    }, heartbeatMs(policy));
    let dispatched = false;
    try {
      if (!base) throw new StreamFailure('TARGET_UNAVAILABLE', 'No agent endpoint configured');
      const attachments = remote ? undefined : await Promise.all((attachmentIds ?? []).map(async fileId => {
        const { record } = await fileService.readFile(fileId, userId, sessionId);
        if (record.uploadedBy !== userId) throw new StreamFailure('ATTACHMENT_FAILED', 'Attachment belongs to another user');
        return { fileId, containerPath: sharedContainerPath(record.storagePath), originalName: record.originalName, mimeType: record.mimeType };
      }));
      const payload = kind === 'compaction'
        ? { customInstructions: parsed.data.customInstructions }
        : { message, attachmentIds, modelOverride, attachments };
      const body = JSON.stringify({
        ...payload, sessionId, agentId: remote ? remoteAgentId : effectiveAgentId,
        runId, traceId: runId, deadlineAt, executionPolicy: policy,
      });
      const url = remote ? `${base}/api/messages/${kind === 'prompt' ? 'send' : 'compact'}` : `${base}/sessions/${sessionId}/${kind === 'prompt' ? 'prompt' : 'compact'}/stream`;
      const dispatch = () => {
        lifetime.signal.throwIfAborted();
        dispatched = true;
        return fetchWithHeaderTimeout(url, { method: 'POST', headers, body }, lifetime.signal, policy.connectTimeoutMs);
      };
      let response = await dispatch();
      if (response.status === 404) {
        dispatched = false;
        await response.text();
        const recovery = await fetchWithHeaderTimeout(remote ? `${base}/api/sessions` : `${base}/sessions`, {
          method: 'POST', headers,
          body: JSON.stringify(remote ? { agentId: remoteAgentId, sessionId } : { sessionId, userId, mode: 'direct' }),
        }, lifetime.signal, policy.connectTimeoutMs);
        if (!recovery.ok) throw new StreamFailure('SESSION_RECOVERY_FAILED', `Session recovery failed: HTTP ${recovery.status} ${await recovery.text()}`);
        await recovery.text();
        eventLog.heal(sessionId, remote ? 'remote' : 'local');
        response = await dispatch();
      }
      if (!response.ok) dispatched = false;
      await pipeSSE(response, sessionId, res, sessionStore, req, effectiveAgentId);
      dispatched = false;
    } catch (error) {
      const code = failureCode(error, lifetime.signal);
      let stopConfirmed: boolean | undefined;
      // A refused/unresolved connection never reached the target, so there is nothing to stop.
      if (dispatched && base && code !== 'TARGET_UNAVAILABLE') {
        try {
          const response = await fetch(remote ? `${base}/api/messages/abort` : `${base}/sessions/${sessionId}/abort`, {
            method: 'POST', headers,
            body: JSON.stringify({ sessionId, agentId: remoteAgentId, runId, reason: code }),
            signal: AbortSignal.timeout(abortTimeoutMs(policy, remote ? 2 : 1)),
          });
          const stopped = await response.json() as { stopped?: boolean };
          stopConfirmed = response.status === 200 && stopped.stopped === true;
        } catch (abortError) {
          stopConfirmed = false;
          eventLog.error('prompt:abort', `${sessionId}/${runId}: ${String(abortError)}`);
        }
      }
      const message = code === 'TIMEOUT' ? '工作執行逾時，已要求停止目前處理'
        : code === 'STREAM_INCOMPLETE' ? '串流在工作完成前中斷，請確認執行狀態後接續'
        : code === 'SESSION_BUSY' ? 'Agent 正在處理前一則訊息，請稍後再試'
        : code === 'TARGET_UNAVAILABLE' ? '代理人服務目前無法連線，請稍後再試'
        : error instanceof Error ? error.message : String(error);
      eventLog.error('prompt:transport', `${sessionId}/${runId} ${code}: ${String(error)}`);
      if (stopConfirmed) {
        await sessionStore.finishRun?.(sessionId, runId, { status: 'error', errorCode: code, errorMessage: message })
          .catch(recordError => eventLog.error('run:record', `${sessionId}/${runId}: ${String(recordError)}`));
      }
      if (!res.destroyed && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({ type: 'error', code, message, sessionId, runId, stopConfirmed })}\n\n`);
      }
    } finally {
      clearInterval(heartbeat);
      lifetime.dispose();
      if (!res.destroyed && !res.writableEnded) res.end();
    }
  };
  router.post('/send', withExecutionPolicy, forwardInteractive('prompt'));
  router.post('/compact', withExecutionPolicy, forwardInteractive('compaction'));

  /**
   * POST /api/messages/abort
   */
  router.post('/abort', async (req, res) => {
    const userId = getUserId(req);
    const parsed = AbortSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.message });

    const { sessionId, agentId: requestAgentId, reason, runId } = parsed.data;
    const session = sessionStore.get(sessionId);
    if (!session || !sessionBelongsTo(session.userId, userId)) return res.status(404).json({ error: 'Session not found' });

    const targetSession = getTargetSession(sessionStore, session, requestAgentId);
    if (!targetSession || !sessionBelongsTo(targetSession.userId, userId)) {
      return res.status(404).json({ error: `Session participant not found: ${requestAgentId}` });
    }
    if (targetSession.mode !== 'direct' || targetSession.legacySharedSession) {
      return res.status(403).json({ error: 'Delegated sessions are read-only' });
    }

    if (targetSession.remoteOrchestrator) {
      try {
        const policy = await policyForRun(sessionStore, sessionId, runId);
        const remoteAgentId = getRemoteAgentId(req, targetSession);
        const resp = await fetch(`${targetSession.remoteOrchestrator}/api/messages/abort`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId },
          body: JSON.stringify({ sessionId, agentId: remoteAgentId, reason, runId }),
          signal: AbortSignal.timeout(abortTimeoutMs(policy, 2)),
        });
        if (!resp.ok) return res.status(resp.status).json({ error: await resp.text() });
        return res.status(resp.status).json(await resp.json());
      } catch (err: any) {
        return res.status(502).json({ error: err.message });
      }
    }

    const endpoint = targetSession.agentEndpoint;
    if (!endpoint) return res.status(400).json({ error: 'No agent endpoint configured for this session' });

    try {
      const policy = await policyForRun(sessionStore, sessionId, runId);
      const resp = await fetch(`${endpoint}/sessions/${sessionId}/abort`, {
        method: 'POST',
        headers: runnerAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ reason: reason ?? 'user_abort', runId }),
        signal: AbortSignal.timeout(abortTimeoutMs(policy)),
      });
      if (!resp.ok) return res.status(resp.status).json({ error: await resp.text() });
      return res.status(resp.status).json(await resp.json());
    } catch (err: any) {
      return res.status(502).json({ error: err.message });
    }
  });

  for (const action of ['steer', 'follow-up'] as const) {
  router.post(`/${action}`, async (req, res) => {
    const userId = getUserId(req);
    const parsed = SteerSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.message });

    const { sessionId, message, runId, agentId: requestAgentId } = parsed.data;
    const session = sessionStore.get(sessionId);
    if (!session || !sessionBelongsTo(session.userId, userId)) return res.status(404).json({ error: 'Session not found' });

    const targetSession = getTargetSession(sessionStore, session, requestAgentId);
    if (!targetSession || !sessionBelongsTo(targetSession.userId, userId)) {
      return res.status(404).json({ error: `Session participant not found: ${requestAgentId}` });
    }
    if (targetSession.mode !== 'direct' || targetSession.legacySharedSession) {
      return res.status(403).json({ error: 'Delegated sessions are read-only' });
    }
    if (rejectClosedSession(targetSession, res)) return;

    const remote = targetSession.remoteOrchestrator;
    const base = remote ?? targetSession.agentEndpoint;
    if (!base) return res.status(503).json({ error: 'Agent endpoint unavailable' });
    let lifetime: ReturnType<typeof requestLifecycle> | undefined;
    try {
      const policy = await policyForRun(sessionStore, sessionId, runId);
      lifetime = requestLifecycle(res, Date.now() + policy.connectTimeoutMs);
      const response = await fetch(remote ? `${base}/api/messages/${action}` : `${base}/sessions/${sessionId}/${action}`, {
        method: 'POST',
        headers: remote
          ? { 'Content-Type': 'application/json', 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId }
          : runnerAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ sessionId, message, runId, agentId: getRemoteAgentId(req, targetSession) }),
        signal: lifetime.signal,
      });
      if (!response.ok) return res.status(response.status).json({ error: await response.text(), code: 'CONTROL_REJECTED', runId });
      return res.json(await response.json());
    } catch (error) {
      eventLog.error('prompt:control', `${sessionId}/${runId}: ${String(error)}`);
      if (!res.destroyed) res.status(502).json({ error: String(error), code: failureCode(error, lifetime?.signal), runId });
    } finally {
      lifetime?.dispose();
    }
  });
  }

  return router;
}
