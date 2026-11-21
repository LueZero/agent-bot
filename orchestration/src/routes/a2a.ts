/**
 * /a2a  路由  (Agent-to-Agent 端點)
 *
 * POST /a2a/call              → 接受 A2A 呼叫（同步等待結果）
 * POST /a2a/call/stream       → 接受 A2A 呼叫（SSE 串流）
 * GET  /a2a/result/:callId    → 查詢 A2A 呼叫結果
 * GET  /a2a/agents            → 列出本機可被呼叫的代理人
 *
 * 使用 A2A_SHARED_SECRET 驗證，不使用 JWT。
 */

import { Router } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import { A2A_SHARED_SECRET } from '../config.js';
import type { A2ARouter } from '../orchestrator/a2a-router.js';
import type { AgentRegistry } from '../orchestrator/agent-registry.js';
import { isSessionClosed, type SessionStore } from '../session/session-store.js';
import { ORCHESTRATOR_INSTANCE_ID } from '../orchestrator/session-liveness.js';
import { sharedContainerPath, type FileService } from '../files/file-service.js';
import {
  isValidSessionId,
  makeChildSessionId,
  verifyDelegationCapability,
  type DelegationCapability,
} from '../orchestrator/delegation-capability.js';
import { DelegationLimiter, normalizeMaxParallel } from '../orchestrator/delegation-limiter.js';
import { nanoid } from 'nanoid';
import { failureCode, MAX_RUN_TIMEOUT_MS, requestLifecycle, RUN_ID_PATTERN } from '../utils/request-lifecycle.js';
import { withExecutionPolicy, requestPolicy, serveExecutionPolicy } from '../orchestrator/execution-policy.js';
import { failureMessage, heartbeatMs, parsePolicy, timeoutSignal } from '../utils/execution-policy.js';
import { StreamFailure } from '../utils/sse.js';

const A2ACallSchema = z.object({
  fromAgentId: z.string().min(1),
  fromSessionId: z.string().min(1),
  toAgentId: z.string().min(1),
  prompt: z.string().min(1),
  shareFileIds: z.array(z.string()).optional(),
  /**
   * 上游已解析的附件（跨主機中繼時由來源端 Orchestrator 填入後傳給目標端）。
   * 若存在則直接使用，跳過 shareFileIds 重新處理（目標端不持有來源端的檔案）。
   */
  resolvedAttachments: z.array(z.object({
    fileId: z.string(),
    containerPath: z.string(),
    originalName: z.string(),
    mimeType: z.string(),
  })).optional(),
  waitForResult: z.literal(true).default(true),
  timeoutMs: z.number().int().min(1).max(MAX_RUN_TIMEOUT_MS).optional(),
  deadlineAt: z.number().int().positive().optional(),
  runId: z.string().regex(RUN_ID_PATTERN).optional(),
  parentRunId: z.string().regex(RUN_ID_PATTERN).optional(),
  traceId: z.string().regex(RUN_ID_PATTERN).optional(),
  childSessionId: z.string().optional(),
  parentAgentId: z.string().optional(),
  remoteForwarded: z.boolean().optional(),
  executionPolicy: z.unknown().optional(),
});

function verifyA2ASecret(req: import('express').Request): boolean {
  if (!A2A_SHARED_SECRET) return false;
  const secret = req.headers['x-a2a-secret'];
  if (typeof secret !== 'string') return false;
  const provided = Buffer.from(secret);
  const expected = Buffer.from(A2A_SHARED_SECRET);
  return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
}

export function buildA2ARouter(
  a2aRouter: A2ARouter,
  registry: AgentRegistry,
  sessionStore?: SessionStore,
  fileService?: FileService,
  limiter = new DelegationLimiter(),
) {
  const router = Router();
  type RequestWithDelegation = import('express').Request & {
    delegationCapability?: DelegationCapability;
    trustedOrchestrator?: boolean;
  };

  type CallData = z.infer<typeof A2ACallSchema>;

  /** Source orchestrator of a cross-host hop; the child's cleanup asks it whether the parent still exists. */
  function callerOrigin(data: CallData, req: RequestWithDelegation): string | undefined {
    if (!req.trustedOrchestrator || !data.remoteForwarded) return undefined;
    const origin = req.headers['x-a2a-origin'];
    if (typeof origin !== 'string' || origin.length > 512) return undefined;
    try {
      const url = new URL(origin);
      return url.protocol === 'http:' || url.protocol === 'https:' ? origin.replace(/\/+$/, '') : undefined;
    } catch {
      return undefined;
    }
  }
  function validateTarget(data: CallData, res: import('express').Response): boolean {
    const target = registry.getA2A(data.toAgentId);
    if (!target) {
      res.status(404).json({ error: `Agent "${data.toAgentId}" is not callable on this node` });
      return false;
    }
    data.toAgentId = target.id;
    return true;
  }

  function validateCaller(
    data: CallData,
    req: RequestWithDelegation,
    res: import('express').Response,
  ): boolean {
    if (!isValidSessionId(data.fromSessionId)) {
      res.status(400).json({ error: 'Invalid source session ID' });
      return false;
    }
    if (req.trustedOrchestrator) return true;
    const grant = req.delegationCapability;
    const session = grant && sessionStore?.getByAgent(grant.sessionId, grant.agentId);
    if (
      !grant
      || grant.sessionId !== data.fromSessionId
      || grant.agentId !== data.fromAgentId
      || !session
      || session.mode !== 'direct'
      || session.userId !== grant.userId
      || isSessionClosed(session)
      || (grant.runId && grant.runId !== data.parentRunId)
    ) {
      res.status(403).json({ error: 'Delegation capability does not match an active direct session' });
      return false;
    }
    const caller = registry.get(data.fromAgentId);
    if (!caller?.delegation?.enabled) {
      res.status(403).json({ error: `Agent "${data.fromAgentId}" is not enabled to delegate` });
      return false;
    }
    if (
      (caller.delegation.allowedTargets
        && !caller.delegation.allowedTargets.includes(data.toAgentId))
    ) {
      res.status(403).json({ error: `Agent "${data.fromAgentId}" may not delegate to "${data.toAgentId}"` });
      return false;
    }
    return true;
  }

  /**
   * Admit a validated call. Source Orchestrators enforce the caller's
   * maxParallel; every hop rejects a second run on the same child Session.
   */
  function admitCall(
    data: CallData,
    req: RequestWithDelegation,
    res: import('express').Response,
  ): (() => void) | undefined {
    const trusted = req.trustedOrchestrator === true;
    const childSessionId = trusted && data.childSessionId
      ? data.childSessionId
      : makeChildSessionId(data.fromSessionId, data.toAgentId);
    const slot = limiter.acquire({
      childKey: `${trusted && data.remoteForwarded ? 'forwarded' : 'source'}:${childSessionId}`,
      source: trusted ? undefined : {
        agentId: data.fromAgentId,
        sessionId: data.fromSessionId,
        maxParallel: normalizeMaxParallel(registry.get(data.fromAgentId)?.delegation?.maxParallel),
      },
    });
    if (!slot.ok) {
      res.status(slot.status).json({ error: slot.message, code: slot.code });
      return undefined;
    }
    return slot.release;
  }

  /** Resolve the authenticated user identity once and carry it across A2A hops. */
  const resolveForwardedUserId = (
    data: z.infer<typeof A2ACallSchema>,
    req: RequestWithDelegation,
  ): string | undefined => {
    if (req.delegationCapability) return req.delegationCapability.userId;
    if (!req.trustedOrchestrator) return undefined;
    const headerUserId = req.headers['x-forwarded-user'];
    return (typeof headerUserId === 'string' && headerUserId)
      || sessionStore?.get(data.fromSessionId)?.userId
      || undefined;
  };

  /** Resolve file IDs independently from the task prompt for both sync and SSE delegation. */
  const resolveCallAttachments = async (
    data: z.infer<typeof A2ACallSchema>,
    req: RequestWithDelegation,
    signal: AbortSignal,
  ) => {
    signal?.throwIfAborted();
    const resolvedAttachments = [...(data.resolvedAttachments ?? [])];
    if (resolvedAttachments.length > 0) {
      if (!(req as RequestWithDelegation).trustedOrchestrator || !fileService) {
        throw new Error('ATTACHMENT_FAILED: resolved attachments require a trusted forwarding node');
      }
      const userId = resolveForwardedUserId(data, req as RequestWithDelegation);
      for (const attachment of resolvedAttachments) {
        const record = fileService.getMetadata(attachment.fileId);
        if (!record || record.uploadedBy !== userId
          || attachment.containerPath !== sharedContainerPath(record.storagePath)) {
          throw new Error('ATTACHMENT_FAILED: forwarded file does not belong to the authenticated user');
        }
      }
      const prompt = data.prompt.includes('[委派附件]')
        ? data.prompt
        : `${data.prompt}\n\n[委派附件]\n以下為本次任務可直接讀取的附件路徑，請使用 read_shared_file：\n${resolvedAttachments
            .map(file => `- ${file.originalName}：${file.containerPath}（${file.mimeType}）`)
            .join('\n')}`;
      return { ...data, prompt, resolvedAttachments };
    }
    if (!data.shareFileIds?.length) {
      return { ...data, resolvedAttachments: undefined };
    }
    if (!fileService || !sessionStore) throw new Error('ATTACHMENT_FAILED: file storage is unavailable');

    const userId = resolveForwardedUserId(data, req)
      || 'system';
    // The caller only knows its own node's /shared paths; the target node must see its copies.
    const pathRewrites: Array<[string, string]> = [];
    // A fileId and its /shared path may both be listed; each file is delivered once.
    const delivered = new Set<string>();
    for (const fileId of data.shareFileIds) {
      try {
        const { buffer, record } = await fileService.readFile(fileId, userId, data.fromSessionId);
        signal?.throwIfAborted();
        if (record.uploadedBy !== userId) throw new Error('Attachment does not belong to the authenticated user');
        if (delivered.has(record.fileId)) continue;
        delivered.add(record.fileId);
        const agentDef = registry.get(data.toAgentId);
        if (!agentDef?.endpoint && !agentDef?.remoteOrchestrator) {
          throw new Error('Attachments require a registered endpoint or explicit remoteOrchestrator');
        }
        const targetOrchestrator = agentDef?.remoteOrchestrator;
        if (targetOrchestrator) {
          const form = new FormData();
          form.append('file', new Blob([new Uint8Array(buffer)], { type: record.mimeType }), record.originalName);
          form.append('sessionId', data.childSessionId ?? makeChildSessionId(data.fromSessionId, data.toAgentId));
          form.append('sessionBound', 'true');
          const connection = timeoutSignal(parsePolicy(data.executionPolicy).connectTimeoutMs, signal);
          let uploadResp: Response;
          try {
            uploadResp = await fetch(`${targetOrchestrator}/api/files/upload`, {
              method: 'POST',
              headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId },
              body: form,
              signal: connection.signal,
            });
          } finally { connection.dispose(); }
          if (uploadResp.ok) {
            const remoteRecord = await uploadResp.json() as { fileId: string; storagePath: string };
            const containerPath = sharedContainerPath(remoteRecord.storagePath);
            pathRewrites.push([sharedContainerPath(record.storagePath), containerPath]);
            resolvedAttachments.push({
              fileId: remoteRecord.fileId,
              containerPath,
              originalName: record.originalName,
              mimeType: record.mimeType,
            });
          } else {
            throw new Error(`Remote upload returned HTTP ${uploadResp.status}: ${await uploadResp.text()}`);
          }
        } else {
          await fileService.shareWithSession(record.fileId, userId, data.childSessionId!);
          resolvedAttachments.push({
            fileId: record.fileId,
            containerPath: sharedContainerPath(record.storagePath),
            originalName: record.originalName,
            mimeType: record.mimeType,
          });
        }
      } catch (e: any) {
        signal?.throwIfAborted();
        console.warn(`[A2A] shareFileIds: failed to sync file ${fileId}:`, e.message);
        throw new Error(`ATTACHMENT_FAILED: ${fileId}: ${e.message}`);
      }
    }
    const basePrompt = pathRewrites.reduce((text, [from, to]) => text.split(from).join(to), data.prompt);
    const prompt = resolvedAttachments.length > 0 && !basePrompt.includes('[委派附件]')
      ? `${basePrompt}\n\n[委派附件]\n以下為本次任務可直接讀取的附件路徑，請使用 read_shared_file：\n${resolvedAttachments
          .map(file => `- ${file.originalName}：${file.containerPath}（${file.mimeType}）`)
          .join('\n')}`
      : basePrompt;
    return { ...data, prompt, resolvedAttachments: resolvedAttachments.length ? resolvedAttachments : undefined };
  };

  function prepareCall(data: CallData, req: RequestWithDelegation) {
    const capability = req.delegationCapability;
    const policy = parsePolicy(data.executionPolicy);
    data.runId ??= nanoid();
    data.traceId ??= nanoid(12);
    data.deadlineAt = Math.min(
      data.deadlineAt ?? Infinity,
      capability?.deadlineAt ?? Infinity,
      Date.now() + Math.min(data.timeoutMs ?? policy.delegationTimeoutMs, policy.delegationTimeoutMs, policy.runTimeoutMs),
    );
    data.childSessionId = req.trustedOrchestrator && data.childSessionId
      ? data.childSessionId
      : makeChildSessionId(data.fromSessionId, data.toAgentId);
  }

  // A2A 鑑權 middleware
  router.use((req, res, next) => {
    const request = req as RequestWithDelegation;
    if (verifyA2ASecret(req)) {
      request.trustedOrchestrator = true;
      return next();
    }
    const token = req.headers['x-delegation-capability'];
    const capability = typeof token === 'string' ? verifyDelegationCapability(token) : undefined;
    if (!capability) return res.status(401).json({ error: 'Invalid A2A credentials' });
    const session = sessionStore?.getByAgent(capability.sessionId, capability.agentId);
    if (
      !session
      || session.mode !== 'direct'
      || session.userId !== capability.userId
      || isSessionClosed(session)
      || !registry.get(capability.agentId)?.delegation?.enabled
    ) {
      return res.status(403).json({ error: 'Delegation capability is no longer authorized' });
    }
    request.delegationCapability = capability;
    next();
  });

  /**
   * POST /a2a/call
   * 同步等待目標代理人回應
   */
  router.get('/runtime-policy', (req, res, next) => {
    if (!(req as RequestWithDelegation).trustedOrchestrator) return res.status(403).json({ error: 'Service credential required' });
    next();
  }, serveExecutionPolicy);

  /**
   * GET /a2a/sessions/:id/liveness
   * Lets a remote node ask whether a parent session it serves still exists here before it cleans up
   * the delegated child. A session whose deletion was accepted counts as gone.
   */
  router.get('/sessions/:id/liveness', (req, res) => {
    if (!(req as RequestWithDelegation).trustedOrchestrator) return res.status(403).json({ error: 'Service credential required' });
    // Without a loaded index (e.g. a missing data volume) "not found" proves nothing, so the caller must keep its child.
    if (!sessionStore?.indexLoaded) return res.status(503).json({ error: 'Session store unavailable' });
    if (!isValidSessionId(req.params.id)) return res.status(400).json({ error: 'Invalid session ID' });
    const records = sessionStore.getAllBySessionId(req.params.id);
    res.json({ instanceId: ORCHESTRATOR_INSTANCE_ID, exists: records.some(record => record.status !== 'deleting') });
  });

  router.post('/call', withExecutionPolicy, async (req, res) => {
    const parsed = A2ACallSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.message });
    }

    const data = parsed.data;
    data.executionPolicy = requestPolicy(res);
    if (!validateTarget(data, res)) return;
    if (!validateCaller(data, req as RequestWithDelegation, res)) return;
    prepareCall(data, req as RequestWithDelegation);
    const release = admitCall(data, req as RequestWithDelegation, res);
    if (!release) return;

    const lifetime = requestLifecycle(res, data.deadlineAt!);

    try {
      const callReq = {
        ...await resolveCallAttachments(data, req, lifetime.signal),
        forwardedUserId: resolveForwardedUserId(data, req),
        childSessionId: data.childSessionId,
        parentAgentId: (req as RequestWithDelegation).trustedOrchestrator
          ? data.parentAgentId ?? data.fromAgentId
          : data.fromAgentId,
        remoteForwarded: (req as RequestWithDelegation).trustedOrchestrator ? data.remoteForwarded : undefined,
        originOrchestrator: callerOrigin(data, req as RequestWithDelegation),
      };
      lifetime.signal.throwIfAborted();
      const result = await a2aRouter.call(callReq, lifetime.signal);
      console.log(`[A2A] call ${parsed.data.fromAgentId} → ${parsed.data.toAgentId} status=${result.status}`);
      if (!res.destroyed && !res.writableEnded) res.json(result);
    } catch (err: any) {
      console.warn(`[A2A] call ${data.fromAgentId} → ${data.toAgentId} failed: ${err.message}`);
      if (!res.destroyed && !res.writableEnded) {
        const code = failureCode(err, lifetime.signal);
        res.status(502).json({ error: err instanceof StreamFailure ? err.message : failureMessage(code, err), code, runId: data.runId });
      }
    } finally {
      release();
      lifetime.dispose();
    }
  });

  /**
   * POST /a2a/call/stream
   * SSE 串流委派——返回子代理人的完整事件流
   *
   * 斷線時立即取消 callStream 下游的 agent fetch 與 nodeStream，
   * 防止 zombie connection 堆積耗盡 orchestrator 的 file descriptor。
   */
  router.post('/call/stream', withExecutionPolicy, async (req, res) => {
    const parsed = A2ACallSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.message });
    }

    const data = parsed.data;
    data.executionPolicy = requestPolicy(res);
    if (!validateTarget(data, res)) return;
    if (!validateCaller(data, req as RequestWithDelegation, res)) return;
    prepareCall(data, req as RequestWithDelegation);
    const release = admitCall(data, req as RequestWithDelegation, res);
    if (!release) return;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const send = (data: object) => {
      if (res.destroyed || res.writableEnded) return;
      try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch { /* client disconnected */ }
    };

    // 建立外部取消控制器：client 斷線（delegate.ts abort/timeout）時立即中止 callStream
    const lifetime = requestLifecycle(res, data.deadlineAt!);
    const heartbeat = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) res.write(': heartbeat\n\n');
    }, heartbeatMs(requestPolicy(res)));

    try {
      const callReq = {
        ...await resolveCallAttachments(data, req, lifetime.signal),
        forwardedUserId: resolveForwardedUserId(data, req),
        childSessionId: data.childSessionId,
        parentAgentId: (req as RequestWithDelegation).trustedOrchestrator
          ? data.parentAgentId ?? data.fromAgentId
          : data.fromAgentId,
        remoteForwarded: (req as RequestWithDelegation).trustedOrchestrator ? data.remoteForwarded : undefined,
        originOrchestrator: callerOrigin(data, req as RequestWithDelegation),
      };
      lifetime.signal.throwIfAborted();
      await a2aRouter.callStream(callReq, (evt) => send(evt), lifetime.signal);
    } catch (err: any) {
      const attachmentFailed = err.message?.startsWith('ATTACHMENT_FAILED');
      const code = attachmentFailed ? 'ATTACHMENT_FAILED' : failureCode(err, lifetime.signal);
      console.warn(`[A2A] stream ${data.fromAgentId} → ${data.toAgentId} failed ${code}: ${err.message}`);
      send({ type: 'error', code, message: attachmentFailed || err instanceof StreamFailure ? err.message : failureMessage(code, err), runId: data.runId });
    } finally {
      release();
      clearInterval(heartbeat);
      lifetime.dispose();
      if (!res.destroyed && !res.writableEnded) res.end();
    }
  });

  /**
   * GET /a2a/result/:callId
   * 查詢 fire-and-forget A2A 呼叫結果
   */
  router.get('/result/:callId', (req, res) => {
    const result = a2aRouter.getResult(req.params.callId);
    if (!result) {
      return res.status(404).json({ error: 'Call not found' });
    }
    const capability = (req as RequestWithDelegation).delegationCapability;
    if (capability && (result.fromSessionId !== capability.sessionId || result.fromAgentId !== capability.agentId)) {
      return res.status(404).json({ error: 'Call not found' });
    }
    res.json(result);
  });

  /**
   * GET /a2a/agents
   * 宣告本機可被 A2A 呼叫的代理人列表（供節點發現）
   */
  router.get('/agents', (req, res) => {
    const request = req as RequestWithDelegation;
    const allowedTargets = request.delegationCapability
      ? registry.get(request.delegationCapability.agentId)?.delegation?.allowedTargets
      : undefined;
    const agents = registry.listA2A()
      .filter(agent => !request.delegationCapability
        || (!allowedTargets || allowedTargets.includes(agent.id)))
      .map(a => ({
      id: a.id, name: a.name, description: a.description,
      endpoint: a.endpoint, remote: !!a.remoteOrchestrator,
    }));
    res.json(agents);
  });

  return router;
}
