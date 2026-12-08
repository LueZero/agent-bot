/**
 * Internal delegation API and authenticated A2A transport relay.
 *
 * Agent Cards and A2A Tasks belong to Runner instances. This router only
 * authenticates callers, resolves policy/files, and forwards remote traffic.
 */

import crypto from 'node:crypto';
import fetch from 'node-fetch';
import { Router } from 'express';
import type { Request, Response as ExpressResponse } from 'express';
import { z } from 'zod';
import { A2A_SHARED_SECRET, ORCHESTRATOR_BASE_URL, STORAGE_DOMAIN_ID } from '../config.js';
import type { A2AClient } from '../a2a/client.js';
import type { AgentRegistry } from '../orchestrator/agent-registry.js';
import { isSessionClosed, type SessionStore } from '../session/session-store.js';
import { ORCHESTRATOR_INSTANCE_ID } from '../orchestrator/session-liveness.js';
import { sharedContainerPath, type FileService } from '../files/file-service.js';
import { isValidSessionId, makeChildSessionId, verifyDelegationCapability, type DelegationCapability } from '../orchestrator/delegation-capability.js';
import { DelegationLimiter, normalizeMaxParallel } from '../orchestrator/delegation-limiter.js';
import { MAX_RUN_TIMEOUT_MS, RUN_ID_PATTERN } from '../utils/request-lifecycle.js';
import { readNodePolicy, serveExecutionPolicy } from '../orchestrator/execution-policy.js';
import { restrictPolicy } from '../utils/execution-policy.js';
import { StreamFailure } from '../utils/sse.js';
import type { A2ARequest } from '../types.js';
import { managedOwnerId, SESSION_EXTENSION, verifySessionGrant } from '../a2a/session-client.js';
import { issueDelegationCapability } from '../orchestrator/delegation-capability.js';
import { removeSessionTree } from './sessions.js';

const DELEGATION_EXTENSION = 'urn:iotbot:delegation:v1';

const DelegationSchema = z.object({
  fromAgentId: z.string().min(1),
  fromSessionId: z.string().min(1),
  toAgentId: z.string().min(1),
  prompt: z.string().min(1),
  shareFileIds: z.array(z.string()).optional(),
  filePaths: z.array(z.string().min(1)).max(32).optional(),
  timeoutMs: z.number().int().min(1).max(MAX_RUN_TIMEOUT_MS).optional(),
  deadlineAt: z.number().int().positive().optional(),
  runId: z.string().regex(RUN_ID_PATTERN),
  parentRunId: z.string().regex(RUN_ID_PATTERN).optional(),
  traceId: z.string().regex(RUN_ID_PATTERN).optional(),
  parentAgentId: z.string().optional(),
  executionPolicy: z.unknown().optional(),
  depth: z.literal(0).default(0),
});

function verifyA2ASecret(req: Request): boolean {
  if (!A2A_SHARED_SECRET) return false;
  const secret = req.headers['x-a2a-secret'];
  if (typeof secret !== 'string') return false;
  const provided = Buffer.from(secret);
  const expected = Buffer.from(A2A_SHARED_SECRET);
  return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
}

interface RequestWithDelegation extends Request {
  delegationCapability?: DelegationCapability;
  trustedOrchestrator?: boolean;
  forwardedUserId?: string;
}

type CallData = z.infer<typeof DelegationSchema>;
type DelegationIdentity = Pick<RequestWithDelegation,
  'delegationCapability' | 'trustedOrchestrator' | 'forwardedUserId'>;

export function validateDelegationCaller(
  data: Pick<CallData, 'fromSessionId' | 'fromAgentId' | 'toAgentId' | 'parentRunId'>,
  grant: DelegationCapability | undefined, registry: AgentRegistry, sessionStore?: SessionStore,
): void {
  if (!isValidSessionId(data.fromSessionId)) {
    throw new StreamFailure('INVALID_SESSION', 'Invalid source session ID');
  }
  const session = grant && sessionStore?.getByAgent(grant.sessionId, grant.agentId);
  if (
    !grant || grant.sessionId !== data.fromSessionId || grant.agentId !== data.fromAgentId
    || !session || session.mode !== 'direct' || session.userId !== grant.userId || isSessionClosed(session)
    || (grant.runId && grant.runId !== data.parentRunId)
  ) {
    throw new StreamFailure('CAPABILITY_INVALID', 'Delegation capability does not match an active direct session');
  }
  const caller = registry.get(data.fromAgentId);
  if (!caller?.delegation?.enabled) {
    throw new StreamFailure('DELEGATION_DISABLED', `Agent "${data.fromAgentId}" is not enabled to delegate`);
  }
  if (caller.delegation.allowedTargets && !caller.delegation.allowedTargets.includes(data.toAgentId)) {
    throw new StreamFailure('TARGET_NOT_ALLOWED', `Agent "${data.fromAgentId}" may not delegate to "${data.toAgentId}"`);
  }
}

interface CallJob {
  requestKey: string;
  userId: string;
  callerAgentId: string;
  grantRunId?: string;
  events: Array<Record<string, unknown>>;
  listeners: Set<ExpressResponse>;
  controller: AbortController;
  done: boolean;
}

function writeEvent(res: ExpressResponse, event: Record<string, unknown>, sequence: number): void {
  if (!res.destroyed && !res.writableEnded) {
    res.write(`id: ${sequence}\ndata: ${JSON.stringify(event)}\n\n`);
  }
}

function forwardResponse(response: Awaited<ReturnType<typeof fetch>>, res: ExpressResponse): void {
  res.status(response.status);
  for (const header of ['content-type', 'cache-control', 'content-disposition', 'content-length']) {
    const value = response.headers.get(header);
    if (value) res.setHeader(header, value);
  }
  if (!response.body) {
    res.end();
    return;
  }
  response.body.on('error', error => res.destroy(error));
  response.body.pipe(res);
}

export function buildA2ARouter(
  a2aClient: A2AClient,
  registry: AgentRegistry,
  sessionStore?: SessionStore,
  fileService?: FileService,
  limiter = new DelegationLimiter(),
) {
  const router = Router();
  const calls = new Map<string, CallJob>();

  function resolveForwardedUserId(data: CallData, identity: DelegationIdentity): string | undefined {
    return identity.delegationCapability?.userId
      ?? identity.forwardedUserId
      ?? sessionStore?.get(data.fromSessionId)?.userId;
  }

  function validateCaller(data: CallData, identity: DelegationIdentity): void {
    validateDelegationCaller(data, identity.delegationCapability, registry, sessionStore);
  }

  async function resolveCallAttachments(
    data: CallData,
    identity: DelegationIdentity,
    signal: AbortSignal,
  ): Promise<Pick<A2ARequest, 'prompt' | 'resolvedAttachments' | 'fileRefs' | 'storageBinding'>> {
    signal.throwIfAborted();
    const principal = identity.delegationCapability;
    const parent = principal && sessionStore?.getByAgent(principal.sessionId, principal.agentId);
    const storageUserId = parent?.storageUserId ?? resolveForwardedUserId(data, identity) ?? 'system';
    const storageBinding = { storageDomainId: STORAGE_DOMAIN_ID, storageUserId };
    if (!data.shareFileIds?.length && !data.filePaths?.length) return { prompt: data.prompt, storageBinding };
    if (!fileService || !sessionStore) throw new Error('ATTACHMENT_FAILED: file storage is unavailable');
    const userId = storageUserId;
    const resolvedAttachments: NonNullable<A2ARequest['resolvedAttachments']> = [];
    const delivered = new Set<string>();
    const records = await Promise.all([
      ...(data.shareFileIds ?? []).map(id => fileService.getMetadata(id, userId)),
      ...(data.filePaths ?? []).map(relative => fileService.describePath(relative, userId)),
    ]).catch(error => { throw new Error(`ATTACHMENT_FAILED: ${error instanceof Error ? error.message : String(error)}`); });
    for (const record of records) {
      const fileId = record.fileId;
      try {
        signal.throwIfAborted();
        if (record.uploadedBy !== userId) throw new Error('Attachment does not belong to the authenticated user');
        if (delivered.has(record.fileId)) continue;
        delivered.add(record.fileId);
        resolvedAttachments.push({
          fileId: record.fileId,
          containerPath: sharedContainerPath(record.storagePath),
          originalName: record.originalName,
          mimeType: record.mimeType,
        });
      } catch (error) {
        signal.throwIfAborted();
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`ATTACHMENT_FAILED: ${fileId}: ${message}`);
      }
    }
    return { prompt: data.prompt, resolvedAttachments, storageBinding, fileRefs: records.map(record => record.fileRef!) };
  }

  async function startCall(data: CallData, identity: DelegationIdentity, job: CallJob): Promise<void> {
    const capability = identity.delegationCapability;
    if (!capability) throw new StreamFailure('CAPABILITY_INVALID', 'Delegation capability is required');
    const target = registry.getA2A(data.toAgentId);
    if (!target) throw new StreamFailure('TARGET_NOT_FOUND', `Agent "${data.toAgentId}" is not callable`);
    validateCaller(data, identity);
    const userId = capability.userId;
    const childSessionId = makeChildSessionId(data.fromSessionId, target.id);
    const slot = limiter.acquire({
      childKey: `source:${childSessionId}`,
      source: {
        agentId: data.fromAgentId,
        sessionId: data.fromSessionId,
        maxParallel: normalizeMaxParallel(registry.get(data.fromAgentId)?.delegation?.maxParallel),
      },
    });
    if (!slot.ok) throw new StreamFailure(slot.code, slot.message);

    try {
      const resolved = await resolveCallAttachments(data, identity, job.controller.signal);
      const result = await a2aClient.callStream({
        ...data,
        ...resolved,
        toAgentId: target.id,
        childSessionId,
        parentAgentId: data.parentAgentId ?? data.fromAgentId,
        forwardedUserId: userId,
        forwardedUserAccount: capability.userAccount,
        executionPolicy: restrictPolicy(readNodePolicy(), data.executionPolicy),
        originOrchestrator: ORCHESTRATOR_BASE_URL,
        waitForResult: true,
      }, event => {
        const sequenced = { ...event, eventSequence: job.events.length };
        job.events.push(sequenced);
        for (const listener of job.listeners) writeEvent(listener, sequenced, job.events.length - 1);
      }, job.controller.signal);
      if (result.status === 'error' && !job.events.some(event => event.type === 'delegation_error')) {
        const event = {
          type: 'delegation_error',
          code: result.errorCode ?? 'DELEGATION_FAILED',
          message: result.errorMessage ?? 'Delegated task failed',
          eventSequence: job.events.length,
        };
        job.events.push(event);
        for (const listener of job.listeners) writeEvent(listener, event, job.events.length - 1);
      }
    } finally {
      slot.release();
    }
  }

  function attachCall(job: CallJob, res: ExpressResponse): void {
    res.status(200).set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    job.events.forEach((event, index) => writeEvent(res, event, index));
    if (job.done) {
      res.end();
      return;
    }
    job.listeners.add(res);
    res.once('close', () => job.listeners.delete(res));
  }

  router.use((req, res, next) => {
    const request = req as RequestWithDelegation;
    if (verifyA2ASecret(req)) {
      request.trustedOrchestrator = true;
      const forwardedUser = req.headers['x-forwarded-user'];
      request.forwardedUserId = typeof forwardedUser === 'string' ? forwardedUser : undefined;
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

  router.post('/delegations/stream', async (req, res) => {
    const request = req as RequestWithDelegation;
    const parsed = DelegationSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.message, code: 'INVALID_REQUEST' });
    const data = parsed.data;
    const identity: DelegationIdentity = { delegationCapability: request.delegationCapability };
    try {
      validateCaller(data, identity);
      const userId = request.delegationCapability!.userId;
      const key = `${userId}\0${data.fromSessionId}\0${data.runId}`;
      const requestKey = JSON.stringify(data);
      let job = calls.get(key);
      if (job && (job.userId !== userId || job.requestKey !== requestKey)) {
        return res.status(409).json({ error: 'Run ID is already bound to another delegation request', code: 'RUN_ID_CONFLICT' });
      }
      if (!job) {
        job = {
          requestKey,
          userId,
          callerAgentId: data.fromAgentId,
          grantRunId: request.delegationCapability!.runId,
          events: [],
          listeners: new Set(),
          controller: new AbortController(),
          done: false,
        };
        calls.set(key, job);
        const currentJob = job;
        void startCall(data, identity, currentJob).catch(error => {
          const code = error instanceof StreamFailure ? error.code : 'DELEGATION_FAILED';
          const message = error instanceof Error ? error.message : String(error);
          const event = { type: 'delegation_error', code, message, eventSequence: currentJob.events.length };
          currentJob.events.push(event);
          for (const listener of currentJob.listeners) writeEvent(listener, event, currentJob.events.length - 1);
        }).finally(() => {
          currentJob.done = true;
          for (const listener of currentJob.listeners) listener.end();
          currentJob.listeners.clear();
          setTimeout(() => {
            if (calls.get(key) === currentJob) calls.delete(key);
          }, 5 * 60_000).unref();
        });
      }
      attachCall(job, res);
    } catch (error) {
      const code = error instanceof StreamFailure ? error.code : 'DELEGATION_FAILED';
      res.status(code === 'CAPABILITY_INVALID' ? 403 : 400).json({
        error: error instanceof Error ? error.message : String(error),
        code,
      });
    }
  });

  router.post('/delegations/:runId/cancel', (req, res) => {
    const request = req as RequestWithDelegation;
    const capability = request.delegationCapability;
    if (!capability || !RUN_ID_PATTERN.test(req.params.runId)) {
      return res.status(400).json({ error: 'Invalid delegation cancellation request' });
    }
    if (req.body?.fromSessionId !== capability.sessionId) {
      return res.status(403).json({ error: 'Cancellation is outside the delegation grant', code: 'CAPABILITY_INVALID' });
    }
    const key = `${capability.userId}\0${capability.sessionId}\0${req.params.runId}`;
    const job = calls.get(key);
    if (!job) return res.status(404).json({ error: 'Delegation run not found', code: 'RUN_NOT_FOUND' });
    if (job.callerAgentId !== capability.agentId || job.grantRunId !== capability.runId) {
      return res.status(403).json({ error: 'Cancellation is outside the delegation grant', code: 'CAPABILITY_INVALID' });
    }
    job.controller.abort(new Error('CANCELLED'));
    res.json({ ok: true });
  });

  router.get('/runtime-policy', (req, res, next) => {
    if (!(req as RequestWithDelegation).trustedOrchestrator) return res.status(403).json({ error: 'Service credential required' });
    next();
  }, serveExecutionPolicy);

  router.get('/sessions/:id/liveness', (req, res) => {
    if (!(req as RequestWithDelegation).trustedOrchestrator) return res.status(403).json({ error: 'Service credential required' });
    if (!sessionStore?.indexLoaded) return res.status(503).json({ error: 'Session store unavailable' });
    if (!isValidSessionId(req.params.id)) return res.status(400).json({ error: 'Invalid session ID' });
    const records = sessionStore.getAllBySessionId(req.params.id);
    res.json({ instanceId: ORCHESTRATOR_INSTANCE_ID, exists: records.some(record => record.status !== 'deleting') });
  });

  router.get('/agents', (req, res) => {
    const request = req as RequestWithDelegation;
    const delegationCaller = Boolean(request.delegationCapability);
    const allowedTargets = request.delegationCapability
      ? registry.get(request.delegationCapability.agentId)?.delegation?.allowedTargets
      : undefined;
    res.json(registry.listA2A()
      .filter(agent => Boolean(agent.endpoint) || (delegationCaller && Boolean(agent.a2a?.cardUrl)))
      .filter(agent => !request.delegationCapability || !allowedTargets || allowedTargets.includes(agent.id))
      .map(agent => {
        const remote = !agent.endpoint;
        return {
          id: agent.id,
          name: agent.name,
          description: agent.description,
          remote,
          ...(delegationCaller && agent.a2a?.skills?.length ? {
            skills: agent.a2a.skills.map(({ id, name, description, tags, examples }) => ({ id, name, description, tags, examples })),
          } : {}),
          ...(!remote ? { endpoint: agent.endpoint } : {}),
        };
      }));
  });

  function localTarget(agentId: string) {
    const agent = registry.getA2A(agentId);
    return agent?.endpoint ? agent : undefined;
  }

  router.get('/agents/:agentId/.well-known/agent-card.json', async (req, res) => {
    const agent = localTarget(req.params.agentId);
    if (!agent) return res.status(404).json({ error: 'Local A2A agent not found', code: 'TARGET_NOT_FOUND' });
    try {
      const response = await fetch(`${agent.endpoint!.replace(/\/+$/, '')}/.well-known/agent-card.json`, {
        headers: { 'X-A2A-Secret': A2A_SHARED_SECRET },
        signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs),
      });
      if (!response.ok) return res.status(response.status).send(await response.text());
      const card = await response.json() as {
        supportedInterfaces?: Array<Record<string, unknown>>;
        capabilities?: { extensions?: Array<{ uri?: string; params?: Record<string, unknown> }> };
      };
      if (!Array.isArray(card.supportedInterfaces) || card.supportedInterfaces.length === 0) {
        return res.status(502).json({ error: 'Runner Agent Card has no supported interface' });
      }
      const baseUrl = `${req.protocol}://${req.get('host')}`;
      const base = `${baseUrl}/a2a/agents/${encodeURIComponent(agent.id)}/protocol`;
      card.supportedInterfaces = card.supportedInterfaces.map((item, index) => index === 0 ? { ...item, url: base } : item);
      for (const extension of card.capabilities?.extensions ?? []) {
        if (extension.uri === SESSION_EXTENSION && extension.params) {
          extension.params = {
            ...extension.params,
            baseUrl: `${baseUrl}/a2a/agents/${encodeURIComponent(agent.id)}/session/v1`,
          };
        }
      }
      res.json(card);
    } catch (error) {
      res.status(502).json({ error: `Unable to retrieve Runner Agent Card: ${String(error)}` });
    }
  });

  router.all<{ agentId: string; contextId: string; '0'?: string }>('/agents/:agentId/session/v1/contexts/:contextId*', async (req, res) => {
    const request = req as RequestWithDelegation;
    const agent = localTarget(req.params.agentId);
    if (!request.trustedOrchestrator || !req.get('x-agent-bot-grant')) return res.status(403).json({ error: 'Scoped Session grant required' });
    if (!agent) return res.status(404).json({ error: 'Local A2A Agent not found' });
    if (!isValidSessionId(req.params.contextId)) return res.status(400).json({ error: 'Invalid context ID' });
    const suffix = String((req.params as Record<string, unknown>)['0'] ?? '');
    if (!/^(?:\/(?:cancel|steer|follow-up|runtime)|\/operations\/[A-Za-z0-9_-]{1,80})?$/.test(suffix)) {
      return res.status(404).json({ error: 'Unsupported Session operation' });
    }
    if (req.method === 'PUT' && (suffix || req.get('idempotency-key') !== req.params.contextId || req.body?.mode !== 'direct')) {
      return res.status(400).json({ error: 'Context creation requires direct mode and a matching Idempotency-Key' });
    }
    let owner: string;
    let delegatedCleanup = false;
    try {
      const scope = req.method === 'PUT' ? 'create' : req.method === 'DELETE' ? 'delete'
        : req.method === 'POST' ? suffix === '/cancel' ? 'cancel' : 'send' : 'read';
      const grant = verifySessionGrant(req.get('x-agent-bot-grant')!, agent.id, req.params.contextId, scope);
      delegatedCleanup = grant.mode === 'delegated';
      owner = delegatedCleanup ? grant.subject : managedOwnerId(grant.issuer, grant.subject);
      if (req.method === 'DELETE' && sessionStore) {
        const shadow = sessionStore.getByAgent(grant.contextId, agent.id);
        if (shadow && (shadow.userId !== owner || (delegatedCleanup ? shadow.mode !== 'delegated' : !shadow.executionContext))) {
          return res.status(409).json({ error: 'Remote execution context identity conflict' });
        }
        if (shadow) {
          const tree = sessionStore.getTree(grant.contextId, owner);
          if (tree.some(record => record.userId !== owner)) return res.status(409).json({ error: 'Remote context tree identity conflict' });
          for (const id of new Set(tree.map(record => record.sessionId))) await sessionStore.markDeleted(id);
          // Ordinary tree cleanup must wait for the Runner extension's deletion confirmation.
          await sessionStore.sealExecutionContext(grant.contextId, agent.id, delegatedCleanup);
        }
      }
      if (grant.mode === 'delegated' && req.method !== 'DELETE') return res.status(403).json({ error: 'Delegated cleanup grant cannot create or send direct conversations' });
      if (req.method === 'PUT' && sessionStore) {
        if (sessionStore.wasDeleted(grant.contextId)) return res.status(409).json({ error: 'Remote execution context was deleted' });
        const existing = sessionStore.getByAgent(grant.contextId, agent.id);
        if (existing && (existing.userId !== owner || !existing.executionContext || isSessionClosed(existing))) {
          return res.status(409).json({ error: 'Remote execution context identity conflict' });
        }
        if (!existing) await sessionStore.create({
          sessionId: grant.contextId, userId: owner, agentId: agent.id, mode: 'direct',
          agentEndpoint: agent.endpoint, executionContext: true,
          storageUserId: grant.storageBinding?.storageUserId,
        });
      }
    } catch (error) {
      return res.status(403).json({ error: error instanceof Error ? error.message : String(error), code: 'GRANT_INVALID' });
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-A2A-Secret': A2A_SHARED_SECRET,
      'X-Agent-Bot-Grant': req.get('x-agent-bot-grant')!,
    };
    const idempotencyKey = req.get('idempotency-key');
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    try {
      const response = await fetch(`${agent.endpoint!.replace(/\/+$/, '')}/a2a/session/v1/contexts/${encodeURIComponent(req.params.contextId)}${suffix}`, {
        method: req.method,
        headers,
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : JSON.stringify(req.body),
        signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs),
        redirect: 'error',
      });
      if (req.method === 'DELETE' && response.status === 200 && sessionStore) {
        const result = await response.json() as { status?: unknown };
        if (result.status !== 'deleted') return res.status(502).json({ error: 'Runner deletion is not confirmed' });
        await sessionStore.markDeleted(req.params.contextId);
        const shadow = sessionStore.getByAgent(req.params.contextId, agent.id);
        if (shadow && (shadow.userId !== owner || (delegatedCleanup ? shadow.mode !== 'delegated' : !shadow.executionContext))) return res.status(409).json({ error: 'Remote context index identity conflict' });
        if (shadow) {
          const failures = await removeSessionTree(sessionStore, fileService, req.params.contextId, owner);
          if (failures.length) return res.status(202).json({ contextId: req.params.contextId, status: 'deleting', failures });
        }
        return res.json(result);
      }
      forwardResponse(response, res);
    } catch (error) {
      if (!res.headersSent) res.status(502).json({ error: 'Session relay failed', code: 'TARGET_UNAVAILABLE' });
      else res.destroy(error as Error);
    }
  });

  router.all('/agents/:agentId/protocol/*', async (req, res) => {
    const agent = localTarget(req.params.agentId);
    if (!agent) return res.status(404).json({ error: 'Local A2A agent not found', code: 'TARGET_NOT_FOUND' });
    const routeParams = req.params as Record<string, unknown>;
    const rpcMethod = String(routeParams['0'] ?? routeParams[''] ?? '');
    if (!['message:send', 'message:stream', 'tasks/get', 'tasks/cancel', 'tasks/list', 'tasks/resubscribe'].includes(rpcMethod)) {
      return res.status(404).json({ error: 'Unsupported A2A method', code: 'METHOD_NOT_FOUND' });
    }
    const request = req as RequestWithDelegation;
    const userId = request.forwardedUserId;
    const sessionGrant = req.get('x-agent-bot-grant');
    if (!request.trustedOrchestrator || (!userId && !sessionGrant)) {
      return res.status(403).json({ error: 'Service credential required' });
    }
    let managedCapability: string | undefined;
    if (sessionGrant) {
      try {
        const grant = verifySessionGrant(sessionGrant, agent.id);
        if ((rpcMethod === 'message:send' || rpcMethod === 'message:stream')) {
          const message = req.body?.message;
          if (message?.contextId !== grant.contextId || grant.scope !== 'send') {
            return res.status(403).json({ error: 'Session grant context does not match the message' });
          }
          const operation = message.metadata?.[SESSION_EXTENSION];
          if (typeof operation?.operationId !== 'string' || !RUN_ID_PATTERN.test(operation.operationId)) {
            return res.status(400).json({ error: 'Stable operation ID required' });
          }
          if (sessionStore) {
            const shadow = sessionStore.getByAgent(grant.contextId, agent.id);
            const owner = managedOwnerId(grant.issuer, grant.subject);
            if (!shadow || shadow.userId !== owner || !shadow.executionContext || isSessionClosed(shadow)) {
              return res.status(409).json({ error: 'Remote execution context is unavailable' });
            }
            const deadlineAt = Math.min(
              typeof operation.deadlineAt === 'number' ? operation.deadlineAt : Date.now(),
              Date.now() + readNodePolicy().runTimeoutMs,
            );
            managedCapability = issueDelegationCapability({
              sessionId: grant.contextId, agentId: agent.id, userId: owner,
              userAccount: grant.userAccount, runId: operation.operationId, deadlineAt,
            });
          }
        }
      } catch (error) {
        return res.status(403).json({ error: error instanceof Error ? error.message : String(error), code: 'GRANT_INVALID' });
      }
    }
    if (!sessionGrant && (rpcMethod === 'message:send' || rpcMethod === 'message:stream')) {
      if (!userId) return res.status(403).json({ error: 'Forwarded identity required' });
      const params = req.body?.params ?? req.body;
      const message = params?.message;
      const envelope = message?.metadata?.[DELEGATION_EXTENSION] as Record<string, unknown> | undefined;
      // Without the delegation profile this is a plain A2A Task, which the Runner runs in its own standard context.
      if (envelope !== undefined && (
        envelope?.remoteForwarded !== true
        || envelope?.depth !== 1
        || envelope?.toAgentId !== agent.id
        || envelope?.forwardedUserId !== userId
        || typeof envelope.childSessionId !== 'string'
        || !isValidSessionId(envelope.childSessionId)
        || typeof envelope.fromSessionId !== 'string'
        || !isValidSessionId(envelope.fromSessionId)
      )) {
        return res.status(400).json({ error: 'Invalid forwarded A2A delegation envelope', code: 'INVALID_REQUEST' });
      }
      // New deployments may have no old index; admission only needs the initialized writable store.
      if (envelope && !sessionStore) return res.status(503).json({ error: 'Session store unavailable' });
      const sessionId = envelope?.childSessionId as string | undefined;
      const existing = envelope && sessionId ? sessionStore!.getByAgent(sessionId, agent.id) : undefined;
      if (!envelope || !sessionId || !sessionStore) {
        // Plain A2A Task: nothing to record on this node.
      } else if (existing) {
        if (isSessionClosed(existing)) {
          return res.status(409).json({ error: 'Delegated Session is archived or being deleted', code: 'SESSION_CLOSED' });
        }
        if (
          existing.userId !== userId
          || existing.mode !== 'delegated'
          || existing.parentSessionId !== envelope.fromSessionId
        ) return res.status(409).json({ error: 'Delegated Session identity conflict', code: 'SESSION_IDENTITY_CONFLICT' });
      } else {
        if (sessionStore.wasDeleted(sessionId)) {
          return res.status(409).json({ error: 'Delegated Session was already deleted', code: 'SESSION_CLOSED' });
        }
        try {
          await sessionStore.create({
            sessionId,
            userId,
            agentId: agent.id,
            mode: 'delegated',
            parentSessionId: envelope.fromSessionId as string,
            parentAgentId: typeof envelope.parentAgentId === 'string' ? envelope.parentAgentId : String(envelope.fromAgentId ?? ''),
            agentEndpoint: agent.endpoint,
            ...(typeof envelope.originOrchestrator === 'string' ? { originOrchestrator: envelope.originOrchestrator } : {}),
          });
        } catch (error) {
          return res.status(409).json({ error: `Unable to record delegated Session: ${String(error)}`, code: 'SESSION_CREATE_FAILED' });
        }
      }
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-A2A-Secret': A2A_SHARED_SECRET,
      ...(userId ? { 'X-Forwarded-User': userId } : {}),
      ...(sessionGrant ? { 'X-Agent-Bot-Grant': sessionGrant } : {}),
      ...(managedCapability ? { 'X-Delegation-Capability': managedCapability } : {}),
    };
    for (const name of ['accept', 'a2a-version', 'a2a-extensions', 'last-event-id']) {
      const value = req.get(name);
      if (value) headers[name] = value;
    }
    const suffix = rpcMethod;
    try {
      const response = await fetch(`${agent.endpoint!.replace(/\/+$/, '')}/a2a/protocol/${suffix}`, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : JSON.stringify(req.body),
        // Header timeout must not become a whole-response timeout for a long A2A stream.
        signal: AbortSignal.timeout(readNodePolicy().runTimeoutMs),
        redirect: 'error',
      });
      forwardResponse(response, res);
    } catch (error) {
      if (!res.headersSent) res.status(502).json({ error: `Unable to relay A2A request: ${String(error)}` });
      else res.destroy(error as Error);
    }
  });

  router.get('/agents/:agentId/runner/sessions/:sessionId/workspace/*', async (req, res) => {
    const request = req as RequestWithDelegation;
    const agent = localTarget(req.params.agentId);
    const sessionId = req.params.sessionId;
    const routeParams = req.params as Record<string, unknown>;
    const relative = String(routeParams['0'] ?? routeParams[''] ?? '');
    const segments = relative.split('/');
    if (
      !request.trustedOrchestrator
      || !agent
      || !isValidSessionId(sessionId)
      || !relative
      || segments.some(segment => !segment || segment === '.' || segment === '..' || segment.includes('\\'))
    ) return res.status(request.trustedOrchestrator ? 400 : 403).json({ error: 'Invalid Runner workspace path' });
    try {
      const url = `${agent.endpoint!.replace(/\/+$/, '')}/sessions/${encodeURIComponent(sessionId)}/workspace/${segments.map(encodeURIComponent).join('/')}`;
      const response = await fetch(url, {
        headers: { 'X-A2A-Secret': A2A_SHARED_SECRET },
        signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs),
      });
      forwardResponse(response, res);
    } catch (error) {
      if (!res.headersSent) res.status(502).json({ error: `Unable to relay Runner workspace file: ${String(error)}` });
      else res.destroy(error as Error);
    }
  });

  return router;
}
