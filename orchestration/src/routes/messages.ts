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
import { getUserAccount, getUserId } from '../middleware/auth.js';
import { eventLog } from '../logger.js';
import type { SessionStore } from '../session/session-store.js';
import { sharedContainerPath, type FileService } from '../files/file-service.js';
import type { SessionRecord, TokenUsage } from '../types.js';
import { rejectClosedSession } from './sessions.js';
import { issueDelegationCapability } from '../orchestrator/delegation-capability.js';
import { runnerAuthHeaders } from '../utils/runner-auth.js';
import { nanoid } from 'nanoid';
import type { Readable } from 'node:stream';
import { consumeSSE, isUnconfirmedRunEvent, StreamFailure } from '../utils/sse.js';
import { failureCode, fetchWithHeaderTimeout, requestLifecycle, RUN_ID_PATTERN } from '../utils/request-lifecycle.js';
import { withExecutionPolicy, requestPolicy, policyForRun } from '../orchestrator/execution-policy.js';
import { abortTimeoutMs, heartbeatMs, restrictPolicy, policyRevision, clientBudgets } from '../utils/execution-policy.js';
import { directA2AClient, sessionManagement } from '../a2a/session-client.js';
import { STORAGE_DOMAIN_ID } from '../config.js';

/** session 所有權檢查：userid 不存在 = 將被 init() 就路過濰的舊 session，拒絕存取（不再用 undefined=allow 遏輯） */
function sessionBelongsTo(sessionUserId: string | undefined, requestUserId: string): boolean {
  if (!sessionUserId) return false; // 無 userId 的 session 不應存在（init 會过濰）
  return sessionUserId === requestUserId;
}

const SendMessageSchema = z.object({
  sessionId: z.string().min(1),
  message: z.string().min(1),
  attachmentIds: z.array(z.string()).max(32).optional(),
  fileRefs: z.array(z.object({ storageDomainId: z.string(), relativePath: z.string().min(1) })).max(32).optional(),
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
          if (evt.type === 'done') {
            if (agentId && evt.usage && typeof evt.usage === 'object') {
              await sessionStore.updateUsage(sessionId, agentId, evt.usage as Partial<TokenUsage>)
                .catch(error => eventLog.error('session:usage', `${sessionId}/${agentId}: ${String(error)}`));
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
  if (terminal && recordedRunId && !isUnconfirmedRunEvent(terminal)) {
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

    const { sessionId, message, attachmentIds, fileRefs, modelOverride, agentId: requestAgentId } = parsed.data;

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
    const runId = parsed.data.runId ?? nanoid();
    const policy = requestPolicy(res);
    const deadlineAt = Math.min(parsed.data.deadlineAt ?? Infinity, Date.now() + policy.runTimeoutMs, kind === 'compaction' ? Date.now() + policy.compactionTimeoutMs : Infinity);
    let attachments;
    try {
      const owner = targetSession.storageUserId ?? userId;
      const records = await Promise.all([
        ...(attachmentIds ?? []).map(id => fileService.getMetadata(id, owner)),
        ...(fileRefs ?? []).map(ref => fileService.resolveReference(ref, owner)),
      ]);
      const distinct = [...new Map(records.map(record => [record.fileId, record])).values()];
      if (distinct.length > 32) return res.status(400).json({ code: 'INVALID_FILE_REFS', error: 'Expected at most 32 distinct attachments' });
      const refs = distinct.map(record => record.fileRef!);
      const inputs = refs.length && !targetSession.a2a && kind === 'prompt' ? fileService.authorizeToolInputs(refs, owner, deadlineAt) : refs;
      attachments = distinct.map((record, i) => ({ fileId: record.fileId, fileRef: inputs[i],
        containerPath: sharedContainerPath(record.storagePath), originalName: record.originalName, mimeType: record.mimeType }));
    } catch (error: any) { return res.status(error.status ?? 400).json({ code: error.code ?? 'ATTACHMENT_FAILED', error: error.message, phase: 'admission' }); }
    if (targetSession.a2a) {
      if (targetSession.a2a.profile === 'standard' && kind === 'compaction') {
        return res.status(422).json({ code: 'CONTROL_UNSUPPORTED', error: 'Standard A2A has no compaction operation' });
      }
      if (modelOverride || (attachments.length && targetSession.a2a.profile !== 'standard' && targetSession.a2a.storageDomainId !== STORAGE_DOMAIN_ID)) {
        return res.status(422).json({ code: 'A2A_INPUT_UNSUPPORTED', error: 'Target does not support this shared storage domain, or a model override was supplied' });
      }
      const lastEventId = req.get('last-event-id');
      if (lastEventId !== undefined && (!/^\d+$/.test(lastEventId) || !Number.isSafeInteger(Number(lastEventId)))) {
        return res.status(400).json({ error: 'Invalid Last-Event-ID' });
      }
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Run-Id', runId);
      res.setHeader('X-A2A-Session', '1');
      res.flushHeaders();
      const heartbeat = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) res.write(': heartbeat\n\n');
      }, heartbeatMs(policy));
      const subscriber = new AbortController();
      const disconnect = () => subscriber.abort();
      res.once('close', disconnect);
      try {
        await directA2AClient(sessionStore).send(targetSession, message, runId, deadlineAt, policy, (event, sequence) => {
          if (!res.destroyed && !res.writableEnded) res.write(`id: ${sequence}\ndata: ${JSON.stringify(event)}\n\n`);
        }, lastEventId === undefined ? -1 : Number(lastEventId), {
          kind: kind === 'compaction' ? 'compaction' : 'prompt',
          subscriberSignal: subscriber.signal,
          files: fileService,
          fileRefs: attachments.map(file => file.fileRef),
          authorizeToolInputs: refs => fileService.authorizeToolInputs(refs, targetSession.storageUserId ?? userId, deadlineAt),
          userAccount: getUserAccount(req),
          ...(parsed.data.customInstructions ? { customInstructions: parsed.data.customInstructions } : {}),
        });
      } catch (error) {
        eventLog.error('a2a:direct-send', `${sessionId}/${runId}: ${String(error)}`);
        if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify({
          type: 'error', code: error instanceof StreamFailure ? error.code : 'A2A_FAILED',
          message: error instanceof Error ? error.message : String(error), sessionId, runId,
        })}\n\n`);
      } finally {
        clearInterval(heartbeat);
        res.off('close', disconnect);
        if (!res.destroyed && !res.writableEnded) res.end();
      }
      return;
    }
    const lifetime = requestLifecycle(res, deadlineAt);

    res.setHeader('X-Run-Id', runId);
    const beginStream = () => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
    };

    const base = effectiveEndpoint;
    const headers = runnerAuthHeaders({
      'Content-Type': 'application/json',
      'X-Delegation-Capability': issueDelegationCapability({ sessionId, agentId: effectiveAgentId, userId, userAccount: getUserAccount(req), runId, deadlineAt }),
    });
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let dispatched = false;
    try {
      // A cross-host Session without an A2A binding used the removed remoteOrchestrator routing.
      if (!base) throw new StreamFailure('TARGET_UNAVAILABLE', 'This Session has no local endpoint or A2A binding');
      const payload = kind === 'compaction'
        ? { customInstructions: parsed.data.customInstructions }
        : { message, attachmentIds, modelOverride, attachments };
      const body = JSON.stringify({
        ...payload, sessionId, agentId: effectiveAgentId,
        runId, traceId: runId, deadlineAt, executionPolicy: policy, verifiedAccount: getUserAccount(req),
      });
      const url = `${base}/sessions/${sessionId}/${kind === 'prompt' ? 'prompt' : 'compact'}/stream`;
      const dispatch = () => {
        lifetime.signal.throwIfAborted();
        dispatched = true;
        return fetchWithHeaderTimeout(url, { method: 'POST', headers, body }, lifetime.signal, policy.connectTimeoutMs);
      };
      let response = await dispatch();
      for (let attempt = 0; !response.ok; attempt++) {
        dispatched = false;
        const body = await response.text();
        let rejection: { code?: string; error?: string; phase?: string } = {};
        try {
          const parsed = JSON.parse(body);
          if (parsed && typeof parsed === 'object') rejection = parsed;
        } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
        // Only a missing Session is recoverable. A missing attachment must not replay the POST.
        if (!(attempt === 0 && response.status === 404 && (rejection.code === 'SESSION_NOT_FOUND'
          || (!rejection.code && rejection.error === 'Session not found')))) {
          const legacyMissingFile = attachments.length > 0 && rejection.code === 'ENOENT';
          const code = legacyMissingFile ? 'FILE_NOT_FOUND' : rejection.code ?? 'TARGET_ERROR';
          const error = legacyMissingFile ? '執行端找不到指定附件，請重新選取或確認共用儲存掛載。' : rejection.error ?? `Runner rejected the request (HTTP ${response.status})`;
          eventLog.error('prompt:rejected', `${sessionId}/${runId} ${code} HTTP ${response.status}`);
          res.status(legacyMissingFile ? 404 : response.status).json({ code, error, sessionId, runId,
            ...(rejection.phase === 'admission' ? { phase: 'admission' } : {}) });
          return;
        }
        const recovery = await fetchWithHeaderTimeout(`${base}/sessions`, {
          method: 'POST', headers,
          body: JSON.stringify({ sessionId, userId, mode: 'direct' }),
        }, lifetime.signal, policy.connectTimeoutMs);
        if (!recovery.ok) throw new StreamFailure('SESSION_RECOVERY_FAILED', `Session recovery failed: HTTP ${recovery.status} ${await recovery.text()}`);
        await recovery.text();
        eventLog.heal(sessionId, 'local');
        response = await dispatch();
      }
      beginStream();
      heartbeat = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) res.write(': heartbeat\n\n');
      }, heartbeatMs(policy));
      await pipeSSE(response, sessionId, res, sessionStore, req, effectiveAgentId);
      dispatched = false;
    } catch (error) {
      const code = failureCode(error, lifetime.signal);
      let stopConfirmed: boolean | undefined;
      // A refused/unresolved connection never reached the target, so there is nothing to stop.
      if (dispatched && base && code !== 'TARGET_UNAVAILABLE') {
        try {
          const response = await fetch(`${base}/sessions/${sessionId}/abort`, {
            method: 'POST', headers,
            body: JSON.stringify({ sessionId, agentId: effectiveAgentId, runId, reason: code }),
            signal: AbortSignal.timeout(abortTimeoutMs(policy, 1)),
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
        if (!res.headersSent) beginStream();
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

    if (targetSession.a2a) {
      if (targetSession.a2a.profile === 'standard') return res.status(422).json({ code: 'CONTROL_UNSUPPORTED', stopped: false, error: 'This agent has no managed Run stop operation' });
      try {
        const policy = await policyForRun(sessionStore, sessionId, runId);
        const result = await directA2AClient(sessionStore).cancel(targetSession, runId, abortTimeoutMs(policy));
        return res.status(result.stopped ? 200 : 202).json({ ...result, runId, sessionId });
      } catch (error) {
        eventLog.error('a2a:cancel', `${sessionId}/${runId}: ${String(error)}`);
        return res.status(502).json({ error: 'Remote cancellation is unconfirmed', code: 'STOP_UNCONFIRMED' });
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

    if (targetSession.a2a) {
      if (targetSession.a2a.profile === 'standard') return res.status(422).json({ code: 'CONTROL_UNSUPPORTED', error: 'This agent has no managed Run steering or follow-up operation' });
      try {
        const policy = await policyForRun(sessionStore, sessionId, runId);
        const response = await sessionManagement(targetSession, 'send', 'POST', `/${action}`, { message, runId }, policy.connectTimeoutMs);
        return res.status(response.status).json(await response.json());
      } catch (error) {
        eventLog.error('a2a:control', `${sessionId}/${runId}: ${String(error)}`);
        return res.status(502).json({ error: 'Remote control failed', code: 'CONTROL_REJECTED' });
      }
    }

    const base = targetSession.agentEndpoint;
    if (!base) return res.status(503).json({ error: 'Agent endpoint unavailable' });
    let lifetime: ReturnType<typeof requestLifecycle> | undefined;
    try {
      const policy = await policyForRun(sessionStore, sessionId, runId);
      lifetime = requestLifecycle(res, Date.now() + policy.connectTimeoutMs);
      const response = await fetch(`${base}/sessions/${sessionId}/${action}`, {
        method: 'POST',
        headers: runnerAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ sessionId, message, runId, agentId: targetSession.agentId }),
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
