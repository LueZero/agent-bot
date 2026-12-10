/** Central delegation admission and Runner policy. Agents serve their own A2A endpoints. */
import crypto from 'node:crypto';
import { Router } from 'express';
import type { Request, Response as ExpressResponse, RequestHandler } from 'express';
import { z } from 'zod';
import { A2A_SHARED_SECRET, STORAGE_DOMAIN_ID } from '../config.js';
import type { A2AClient } from '../a2a/client.js';
import type { AgentRegistry } from '../orchestrator/agent-registry.js';
import { isSessionClosed, type SessionStore } from '../session/session-store.js';
import { sharedContainerPath, type FileService } from '../files/file-service.js';
import { isValidSessionId, makeChildSessionId, verifyDelegationCapability, type DelegationCapability } from '../orchestrator/delegation-capability.js';
import { DelegationLimiter, normalizeMaxParallel } from '../orchestrator/delegation-limiter.js';
import { MAX_RUN_TIMEOUT_MS, RUN_ID_PATTERN } from '../utils/request-lifecycle.js';
import { readNodePolicy, serveExecutionPolicy } from '../orchestrator/execution-policy.js';
import { restrictPolicy } from '../utils/execution-policy.js';
import { StreamFailure } from '../utils/sse.js';
import type { A2ARequest, AgentDefinition, SessionRecord } from '../types.js';

const DelegationSchema = z.object({
  fromAgentId: z.string().min(1),
  fromSessionId: z.string().min(1),
  toAgentId: z.string().min(1),
  prompt: z.string().min(1),
  shareFileIds: z.array(z.string()).max(32).optional(),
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

type CallData = z.infer<typeof DelegationSchema>;
interface Caller {
  grant: DelegationCapability;
  session: SessionRecord;
  agent: AgentDefinition;
  runnerAgentId: string;
  runnerSessionId: string;
  parentPolicy?: unknown;
}

async function authorizeCaller(grant: DelegationCapability, registry: AgentRegistry, store?: SessionStore): Promise<Caller | undefined> {
  if (!store || !isValidSessionId(grant.sessionId)) return;
  const session = store.getByAgent(grant.sessionId, grant.agentId);
  const agent = registry.get(grant.agentId);
  if (!session || session.mode !== 'direct' || session.userId !== grant.userId || isSessionClosed(session)
      || session.a2aPublicPeer || session.standardPeer || agent?.delegation?.enabled !== true) return;
  const binding = session.a2a;
  if (binding || agent.a2a?.cardUrl || session.a2aCardUrl) {
    // Managed tools report the pinned Runner ID, not necessarily the central catalog alias.
    if (binding?.profile !== 'agent-bot-session-v1' || binding.mode || !binding.delegationEnabled
        || !agent.a2a?.cardUrl || agent.a2a.auth === 'none' || agent.a2a.cardUrl.replace(/\/+$/, '') !== binding.cardUrl
        || !grant.runId || !RUN_ID_PATTERN.test(grant.runId) || !grant.deadlineAt) return;
    const run = await store.readRun(grant.sessionId, grant.runId).catch(() => undefined);
    if (!run || run.transport !== 'a2a' || run.kind !== 'prompt' || run.status !== 'running' || run.runId !== grant.runId
        || run.agentId !== grant.agentId || run.userId !== grant.userId || run.userAccount !== grant.userAccount
        || run.deadlineAt !== grant.deadlineAt || grant.deadlineAt <= Date.now()) return;
    return { grant, session, agent, runnerAgentId: binding.agentId, runnerSessionId: binding.contextId, parentPolicy: run.policy };
  }
  return { grant, session, agent, runnerAgentId: grant.agentId, runnerSessionId: grant.sessionId };
}

interface CallJob {
  requestKey: string;
  callerAgentId: string;
  grantRunId?: string;
  events: Array<Record<string, unknown>>;
  listeners: Set<ExpressResponse>;
  controller: AbortController;
  done: boolean;
}

function writeEvent(res: ExpressResponse, event: Record<string, unknown>, sequence: number): void {
  if (!res.destroyed && !res.writableEnded) res.write(`id: ${sequence}\ndata: ${JSON.stringify(event)}\n\n`);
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
  const requireCaller: RequestHandler = async (req, res, next) => {
    const token = req.get('x-delegation-capability');
    const grant = token && verifyDelegationCapability(token);
    if (!grant) return res.status(401).json({ error: 'Delegation capability required' });
    try {
      const caller = await authorizeCaller(grant, registry, sessionStore);
      if (!caller) return res.status(403).json({ error: 'Delegation capability is no longer authorized', code: 'CAPABILITY_INVALID' });
      res.locals.caller = caller;
      next();
    } catch (error) { next(error); }
  };

  async function resolveCallAttachments(
    data: CallData, caller: Caller, signal: AbortSignal,
  ): Promise<Pick<A2ARequest, 'prompt' | 'resolvedAttachments' | 'fileRefs' | 'storageBinding'>> {
    signal.throwIfAborted();
    const userId = caller.session.storageUserId ?? caller.grant.userId;
    const storageBinding = { storageDomainId: STORAGE_DOMAIN_ID, storageUserId: userId };
    if (!data.shareFileIds?.length && !data.filePaths?.length) return { prompt: data.prompt, storageBinding };
    if (!fileService) throw new Error('ATTACHMENT_FAILED: file storage is unavailable');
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
        throw new Error(`ATTACHMENT_FAILED: ${fileId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (delivered.size > 32) throw new Error('ATTACHMENT_FAILED: expected at most 32 distinct attachments');
    return { prompt: data.prompt, resolvedAttachments, storageBinding, fileRefs: [...new Map(records.map(record => [record.fileId, record.fileRef!])).values()] };
  }

  function publish(job: CallJob, event: Record<string, unknown>) {
    const sequence = job.events.length;
    const sequenced = { ...event, eventSequence: sequence };
    job.events.push(sequenced);
    for (const listener of job.listeners) writeEvent(listener, sequenced, sequence);
  }

  async function startCall(data: CallData, caller: Caller, job: CallJob): Promise<void> {
    const { grant, agent } = caller;
    const target = registry.getA2A(data.toAgentId);
    const reject = (code: string, message: string) => publish(job, { type: 'delegation_error', code, message, notDispatched: true });
    if (!target) return reject('TARGET_NOT_FOUND', `Agent "${data.toAgentId}" is not callable`);
    const childSessionId = makeChildSessionId(grant.sessionId, target.id);
    const slot = limiter.acquire({
      childKey: `source:${childSessionId}`,
      source: { agentId: grant.agentId, sessionId: grant.sessionId, maxParallel: normalizeMaxParallel(agent.delegation?.maxParallel) },
    });
    if (!slot.ok) return reject(slot.code, slot.message);
    try {
      let resolved: Awaited<ReturnType<typeof resolveCallAttachments>>;
      try { resolved = await resolveCallAttachments(data, caller, job.controller.signal); }
      catch (error) {
        return reject('ATTACHMENT_FAILED', error instanceof Error ? error.message : String(error));
      }
      const result = await a2aClient.callStream({
        ...data,
        ...resolved,
        fromAgentId: grant.agentId, fromSessionId: grant.sessionId, parentAgentId: grant.agentId,
        toAgentId: target.id, childSessionId,
        forwardedUserId: grant.userId, forwardedUserAccount: grant.userAccount,
        deadlineAt: Math.min(grant.expiresAt, grant.deadlineAt ?? Infinity, data.deadlineAt ?? Infinity),
        executionPolicy: restrictPolicy(restrictPolicy(readNodePolicy(), caller.parentPolicy), data.executionPolicy),
        waitForResult: true,
      }, event => publish(job, event), job.controller.signal);
      if (result.status === 'error' && !job.events.some(event => event.type === 'delegation_error')) {
        publish(job, { type: 'delegation_error', code: result.errorCode ?? 'DELEGATION_FAILED', message: result.errorMessage ?? 'Delegated task failed' });
      }
    } finally { slot.release(); }
  }

  function attachCall(job: CallJob, res: ExpressResponse): void {
    res.status(200).set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    job.events.forEach((event, index) => writeEvent(res, event, index));
    if (job.done) { res.end(); return; }
    job.listeners.add(res);
    res.once('close', () => job.listeners.delete(res));
  }

  router.post('/delegations/stream', requireCaller, (req, res) => {
    const parsed = DelegationSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.message, code: 'INVALID_REQUEST' });
    const data = parsed.data;
    const caller: Caller = res.locals.caller;
    const { grant, agent } = caller;
    if (data.fromSessionId !== caller.runnerSessionId || data.fromAgentId !== caller.runnerAgentId
        || (data.parentAgentId !== undefined && data.parentAgentId !== caller.runnerAgentId)
        || (grant.runId && data.parentRunId !== grant.runId)) {
      return res.status(403).json({ error: 'Delegation caller does not match the authorized parent', code: 'CAPABILITY_INVALID' });
    }
    if (agent.delegation?.allowedTargets && !agent.delegation.allowedTargets.includes(data.toAgentId)) {
      return res.status(403).json({ error: `Agent "${grant.agentId}" may not delegate to "${data.toAgentId}"`, code: 'TARGET_NOT_ALLOWED' });
    }
    const key = `${grant.userId}\0${grant.sessionId}\0${data.runId}`;
    const requestKey = JSON.stringify(data);
    let job = calls.get(key);
    if (job && (job.callerAgentId !== grant.agentId || job.grantRunId !== grant.runId || job.requestKey !== requestKey)) {
      return res.status(409).json({ error: 'Run ID is already bound to another delegation request', code: 'RUN_ID_CONFLICT' });
    }
    if (!job) {
      job = { requestKey, callerAgentId: grant.agentId, grantRunId: grant.runId, events: [], listeners: new Set(), controller: new AbortController(), done: false };
      calls.set(key, job);
      const currentJob = job;
      void startCall(data, caller, currentJob).catch(error => {
        publish(currentJob, { type: 'delegation_error', code: error instanceof StreamFailure ? error.code : 'DELEGATION_FAILED',
          message: error instanceof Error ? error.message : String(error) });
      }).finally(() => {
        currentJob.done = true;
        for (const listener of currentJob.listeners) listener.end();
        currentJob.listeners.clear();
        setTimeout(() => { if (calls.get(key) === currentJob) calls.delete(key); }, 5 * 60_000).unref();
      });
    }
    attachCall(job, res);
  });

  router.post('/delegations/:runId/cancel', requireCaller, (req, res) => {
    const caller: Caller = res.locals.caller;
    const { grant } = caller;
    const runId = req.params.runId;
    if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) return res.status(400).json({ error: 'Invalid delegation cancellation request' });
    if (req.body?.fromSessionId !== caller.runnerSessionId) {
      return res.status(403).json({ error: 'Cancellation is outside the delegation grant', code: 'CAPABILITY_INVALID' });
    }
    const job = calls.get(`${grant.userId}\0${grant.sessionId}\0${runId}`);
    if (!job) return res.status(404).json({ error: 'Delegation run not found', code: 'RUN_NOT_FOUND' });
    if (job.callerAgentId !== grant.agentId || job.grantRunId !== grant.runId) {
      return res.status(403).json({ error: 'Cancellation is outside the delegation grant', code: 'CAPABILITY_INVALID' });
    }
    job.controller.abort(new Error('CANCELLED'));
    res.json({ ok: true });
  });

  router.get('/runtime-policy', (req, res, next) => {
    if (!verifyA2ASecret(req)) return res.status(req.get('x-delegation-capability') ? 403 : 401).json({ error: 'Service credential required' });
    next();
  }, serveExecutionPolicy);

  router.get('/agents', requireCaller, (_req, res) => {
    const { agent: caller }: Caller = res.locals.caller;
    const allowedTargets = caller.delegation?.allowedTargets;
    res.json(registry.listA2A()
      .filter(agent => agent.endpoint || agent.a2a?.cardUrl)
      .filter(agent => !allowedTargets || allowedTargets.includes(agent.id))
      .map(agent => ({
        id: agent.id, name: agent.name, description: agent.description, remote: !agent.endpoint,
        ...(agent.a2a?.skills?.length ? {
          skills: agent.a2a.skills.map(({ id, name, description, tags, examples }) => ({ id, name, description, tags, examples })),
        } : {}),
      })));
  });
  return router;
}
