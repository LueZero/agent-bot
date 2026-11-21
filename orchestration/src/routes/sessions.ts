/**
 * /api/sessions  路由
 *
 * POST /api/sessions              建立新 session（代理到 agent endpoint）
 * GET  /api/sessions              列出使用者的所有 session
 * GET  /api/sessions/:id          取得 session 詳細
 * DELETE /api/sessions/:id        封存 session
 */

import { Router } from 'express';
import { z } from 'zod';
import multer from 'multer';
import fetch from 'node-fetch';
import { getUserId } from '../middleware/auth.js';
import { A2A_SHARED_SECRET, MAX_FILE_SIZE_BYTES, REMOTE_ORCHESTRATORS, SESSION_MAX_AGE_DAYS } from '../config.js';
import { eventLog } from '../logger.js';
import { isSessionClosed, type SessionStore } from '../session/session-store.js';
import { askParentLiveness, type ParentLiveness } from '../orchestrator/session-liveness.js';
import { FilePolicyError, resolveUploadType } from '../files/file-policy.js';
import type { SessionRecord } from '../types.js';
import type { ExecutionPolicy } from '../utils/execution-policy.js';
import type { FileService } from '../files/file-service.js';
import {
  isValidSessionId,
  issueDelegationCapability,
} from '../orchestrator/delegation-capability.js';
import { runnerAuthHeaders } from '../utils/runner-auth.js';
import { failureCode, fetchWithHeaderTimeout, forwardDownload, requestLifecycle, RUN_ID_PATTERN } from '../utils/request-lifecycle.js';
import { nanoid } from 'nanoid';
import { withExecutionPolicy, requestPolicy, readNodePolicy, policyForRun } from '../orchestrator/execution-policy.js';
import { abortTimeoutMs, failureMessage } from '../utils/execution-policy.js';
import { consumeSSE, StreamFailure } from '../utils/sse.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_SIZE_BYTES } });

/** session 所有權檢查：userid 不存在 = 將被 init() 就路過濰的舊 session，拒絕存取（不再用 undefined=allow 遏輯） */
function sessionBelongsTo(sessionUserId: string | undefined, requestUserId: string): boolean {
  if (!sessionUserId) return false; // 無 userId 的 session 不應存在（init 會过濰）
  return sessionUserId === requestUserId;
}
import type { AgentRegistry } from '../orchestrator/agent-registry.js';

function getRequestedSession(sessionStore: SessionStore, sessionId: string, agentId?: string) {
  return agentId ? sessionStore.getByAgent(sessionId, agentId) : sessionStore.get(sessionId);
}

function isReadOnlySession(session: { mode: string; legacySharedSession?: boolean }): boolean {
  return session.mode !== 'direct' || session.legacySharedSession === true;
}

/** Rejects new work on a session that is archived or whose deletion was accepted. */
export function rejectClosedSession(session: SessionRecord, res: import('express').Response): boolean {
  if (!isSessionClosed(session)) return false;
  res.status(409).json({
    error: session.status === 'deleting' ? 'Session is being deleted' : 'Session is archived',
    code: session.status === 'deleting' ? 'SESSION_DELETING' : 'SESSION_CLOSED',
  });
  return true;
}

function remoteAgentIdOf(agentRegistry: AgentRegistry | undefined, agentId: string): string {
  return agentRegistry?.get(agentId)?.remoteAgentId ?? agentId;
}

function getRemoteAgentId(req: import('express').Request, agentId: string): string {
  return remoteAgentIdOf((req.app as any)._agentRegistry as AgentRegistry | undefined, agentId);
}

const CreateSessionSchema = z.object({
  agentId: z.string().min(1),
  sessionId: z.string().optional(), // 跨主機時可由呼叫方指定（統一 ID）
});

function remoteHeaders(userId: string): Record<string, string> {
  return { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId };
}

/**
 * Session creation failed with a timeout, network error or 5xx, so the target may still have created it.
 * Delete it in the background to avoid an orphan; never called for 4xx (target refused, e.g. ID owned by another user).
 */
export function discardUncertainSession(url: string, headers: Record<string, string>): Promise<void> {
  // The target may first finish its pending create (another connect window) and then stop it (abort grace).
  const policy = readNodePolicy();
  return fetch(url, { method: 'DELETE', headers, signal: AbortSignal.timeout(policy.connectTimeoutMs + abortTimeoutMs(policy)) })
    .then(async response => {
      await response.text();
      if (!response.ok && response.status !== 404) console.warn(`[sessions] Orphan cleanup ${url} returned HTTP ${response.status}`);
    })
    .catch(error => console.warn(`[sessions] Orphan cleanup ${url} failed:`, (error as Error).message));
}

/**
 * Accepts the deletion durably (the tree turns 'deleting' and stops taking work), then notifies every
 * Runner and remote Orchestrator in the tree and drops the records once all of them confirmed.
 * Returns the targets that could not confirm yet; those trees are retried by retryPendingDeletions.
 */
const inFlightDeletions = new Map<string, Promise<string[]>>();
export function removeSessionTree(
  sessionStore: SessionStore, fileService: FileService | undefined, sessionId: string, userId: string,
): Promise<string[]> {
  const running = inFlightDeletions.get(sessionId);
  if (running) return running;
  const attempt = removeSessionTreeOnce(sessionStore, fileService, sessionId, userId)
    .finally(() => inFlightDeletions.delete(sessionId));
  inFlightDeletions.set(sessionId, attempt);
  return attempt;
}

async function removeSessionTreeOnce(
  sessionStore: SessionStore, fileService: FileService | undefined, sessionId: string, userId: string,
): Promise<string[]> {
  const allRecords = await sessionStore.markDeleting(sessionId);
  if (!allRecords.length) return [];
  // 重複的 remoteOrchestrator URL 只呼叫一次
  const notifiedRemotes = new Set<string>();
  const failures: string[] = [];
  for (const r of allRecords) {
    const remoteKey = `${r.remoteOrchestrator ?? ''}:${r.sessionId}`;
    if (r.remoteOrchestrator && !notifiedRemotes.has(remoteKey)) {
      notifiedRemotes.add(remoteKey);
      try {
        const resp = await fetch(
          `${r.remoteOrchestrator}/api/sessions/${r.sessionId}`,
          { method: 'DELETE', headers: {
            'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId,
            ...(r.parentSessionId ? { 'X-Delegation-Parent': r.parentSessionId } : {}),
          }, signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs) },
        );
        // 202: the remote node accepted the deletion durably and finishes it with its own retries.
        if (!resp.ok && resp.status !== 404) failures.push(`${r.agentId}: HTTP ${resp.status} ${await resp.text()}`);
        else await resp.text();
      } catch (e: any) {
        console.warn(`[sessions] Remote DELETE failed for ${sessionId}:`, e.message);
        failures.push(`${r.agentId}: ${e.message}`);
      }
    }
    if (r.agentEndpoint) {
      try {
        const response = await fetch(`${r.agentEndpoint}/sessions/${r.sessionId}`, {
          method: 'DELETE', headers: runnerAuthHeaders(), signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs),
        });
        if (!response.ok && response.status !== 404) failures.push(`${r.agentId}: HTTP ${response.status} ${await response.text()}`);
        else await response.text();
      } catch (error) {
        failures.push(`${r.agentId}: ${String(error)}`);
      }
    }
  }
  if (failures.length) {
    console.warn(`[sessions] Cleanup of ${sessionId} incomplete; will retry:`, failures);
    await sessionStore.recordDeletionAttempt(sessionId, failures);
    return failures;
  }
  eventLog.session('delete', sessionId);
  const removedIds = allRecords.map(record => record.sessionId);
  await sessionStore.delete(sessionId);
  try {
    await fileService?.releaseSessions(id => sessionStore.get(id) !== undefined, removedIds);
  } catch (error) {
    // Leftovers are swept on the next start.
    console.warn('[sessions] Delegated file cleanup failed:', error);
  }
  return [];
}

/** Retries accepted deletions whose targets could not confirm, backing off from 5 to 60 minutes. */
export async function retryPendingDeletions(
  sessionStore: SessionStore, fileService: FileService | undefined, now = Date.now(),
): Promise<number> {
  let completed = 0;
  for (const record of sessionStore.pendingDeletions()) {
    const { attempts, lastAttemptAt } = record.deletion!;
    const backoffMs = Math.min(60, 5 * Math.max(1, attempts)) * 60_000;
    if (lastAttemptAt !== undefined && now - lastAttemptAt < backoffMs) continue;
    if (!(await removeSessionTree(sessionStore, fileService, record.sessionId, record.userId)).length) completed++;
  }
  if (completed) console.log(`[sessions] Completed ${completed} pending session deletion(s)`);
  return completed;
}

/**
 * A delegated child whose parent is not on this node was started by another Orchestrator. It is removed
 * after SESSION_MAX_AGE_DAYS idle only when its source node explicitly confirms the parent is gone or
 * being deleted; an unreachable or older source keeps it. Children without a recorded source (created
 * before the source was recorded) ask the configured remote nodes, and are kept when there are none.
 */
export async function purgeOrphanedDelegations(
  sessionStore: SessionStore, fileService: FileService | undefined, agentRegistry?: AgentRegistry,
): Promise<number> {
  const cutoff = Date.now() - SESSION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  const candidates = sessionStore.orphanedDelegations(cutoff);
  if (!candidates.length) return 0;
  const timeoutMs = readNodePolicy().connectTimeoutMs;
  const knownRemotes = [...new Set([
    ...REMOTE_ORCHESTRATORS,
    ...(agentRegistry?.list() ?? []).map(agent => agent.remoteOrchestrator).filter((url): url is string => !!url),
  ])];
  const silentOrigins = new Set<string>();
  const answers = new Map<string, ParentLiveness>();
  const ask = async (origin: string, parentSessionId: string, userId: string): Promise<ParentLiveness> => {
    if (silentOrigins.has(origin)) return 'unknown';
    const key = `${origin}\n${parentSessionId}\n${userId}`;
    let answer = answers.get(key);
    if (!answer) {
      answer = await askParentLiveness(origin, parentSessionId, userId, timeoutMs);
      answers.set(key, answer);
      // One silent source is not asked again in this pass, so an outage cannot stall housekeeping.
      if (answer === 'unknown') silentOrigins.add(origin);
    }
    return answer;
  };
  let removed = 0;
  let kept = 0;
  for (const record of candidates) {
    const origins = record.originOrchestrator ? [record.originOrchestrator] : knownRemotes;
    // Without any node to ask (e.g. a child recorded before sources were tracked) nothing can confirm the parent is gone.
    let verdict: ParentLiveness = origins.length ? 'absent' : 'unknown';
    for (const origin of origins) {
      const answer = await ask(origin, record.parentSessionId!, record.userId);
      if (answer !== 'absent') { verdict = answer; break; }
    }
    if (verdict !== 'absent') { kept++; continue; }
    if (!(await removeSessionTree(sessionStore, fileService, record.sessionId, record.userId)).length) removed++;
  }
  if (kept) console.log(`[sessions] Kept ${kept} idle delegated session(s): the source node still has the parent or did not confirm its removal`);
  if (removed) console.log(`[sessions] Removed ${removed} delegated session(s) whose parent no longer exists`);
  return removed;
}

const RUNNER_FAILURE_CODES: Record<string, string> = {
  failed: 'TARGET_ERROR', cancelled: 'CANCELLED', timed_out: 'TIMEOUT', interrupted: 'INTERRUPTED',
};

/**
 * Maps what a Runner (succeeded/failed/...) or a remote Orchestrator (done/error) reports onto the one vocabulary
 * the Run API exposes: running | cancelling | done | error (+ errorCode), the same as a stored Run record.
 */
export function normalizeRunState(state: Record<string, unknown>): Record<string, unknown> {
  const status = String(state.status ?? '');
  if (status === 'succeeded') return { ...state, status: 'done' };
  if (status === 'error' || status in RUNNER_FAILURE_CODES) {
    return {
      ...state,
      status: 'error',
      errorCode: typeof state.errorCode === 'string' ? state.errorCode : RUNNER_FAILURE_CODES[status] ?? 'TARGET_ERROR',
      errorMessage: typeof state.errorMessage === 'string' ? state.errorMessage : `Target reported ${status}`,
    };
  }
  return state;
}

/** Records the terminal outcome a target reported; returns false while it is still running. */
async function persistReportedOutcome(sessionStore: SessionStore, sessionId: string, runId: string, state: Record<string, unknown>): Promise<boolean> {
  const normalized = normalizeRunState(state);
  if (normalized.status === 'done') {
    await sessionStore.finishRun(sessionId, runId, { status: 'done' });
    return true;
  }
  if (normalized.status === 'error') {
    await sessionStore.finishRun(sessionId, runId, {
      status: 'error', errorCode: normalized.errorCode as string, errorMessage: normalized.errorMessage as string,
    });
    return true;
  }
  return false;
}

async function fetchRunState(session: SessionRecord, runId: string, timeoutMs: number, agentId = session.agentId) {
  const remote = session.remoteOrchestrator;
  const base = remote ?? session.agentEndpoint;
  if (!base) throw new Error('Run target unavailable');
  const suffix = remote ? `?agentId=${encodeURIComponent(agentId)}` : '';
  return fetch(`${base}${remote ? '/api' : ''}/sessions/${session.sessionId}/runs/${runId}${suffix}`, {
    headers: remote ? { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': session.userId } : runnerAuthHeaders(),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/**
 * Brings Run records that nothing will finish any more to a terminal state, without guessing outcomes:
 * - a delegation is executed inside the Orchestrator, so one left by an earlier process (or past its deadline)
 *   can no longer deliver its result and is INTERRUPTED;
 * - a direct conversation whose stream broke is asked of its target once the deadline has passed; a target
 *   with no record of the run means it was lost (INTERRUPTED), an unreachable target is retried next pass.
 */
export async function reconcileRuns(sessionStore: SessionStore, processStartedAt: number, agentRegistry?: AgentRegistry): Promise<number> {
  let settled = 0;
  for (const { sessionId, runId, record } of await sessionStore.runningRuns()) {
    const policy = (record.policy ?? readNodePolicy()) as ExecutionPolicy;
    const expired = typeof record.deadlineAt !== 'number' || record.deadlineAt + policy.cancelGraceMs < Date.now();
    try {
      if (record.callId) {
        if (Number(record.startedAt) >= processStartedAt && !expired) continue;
        await sessionStore.finishRun(sessionId, runId, {
          status: 'error', errorCode: 'INTERRUPTED',
          errorMessage: 'The Orchestrator stopped before the delegation finished; its result was not delivered',
        });
        settled++;
        continue;
      }
      if (!expired) continue;
      const session = (typeof record.agentId === 'string' && sessionStore.getByAgent(sessionId, record.agentId)) || sessionStore.get(sessionId);
      if (!session) continue;
      // The remote Orchestrator knows the session under its own agent name; a wrong name would read as "no such run".
      const response = await fetchRunState(
        session, runId, readNodePolicy().connectTimeoutMs,
        session.remoteOrchestrator ? remoteAgentIdOf(agentRegistry, session.agentId) : session.agentId,
      );
      if (response.status === 404) {
        await response.text();
        await sessionStore.finishRun(sessionId, runId, {
          status: 'error', errorCode: 'INTERRUPTED', errorMessage: 'The target has no record of this run',
        });
        settled++;
      } else if (response.ok && await persistReportedOutcome(sessionStore, sessionId, runId, await response.json() as Record<string, unknown>)) {
        settled++;
      } else if (!response.bodyUsed) {
        await response.text();
      }
    } catch (error) {
      console.warn(`[sessions] Run ${sessionId}/${runId} could not be reconciled yet:`, (error as Error).message);
    }
  }
  if (settled) console.log(`[sessions] Settled ${settled} run record(s) left running`);
  return settled;
}

export function buildSessionsRouter(sessionStore: SessionStore, fileService?: FileService) {
  const router = Router();
  // A trusted Orchestrator's compensating DELETE may arrive before its delayed POST (see
  // discardUncertainSession). Remember the unknown ID so the late POST cannot create an orphan.
  const deletedBeforeCreate = new Map<string, number>();
  const TOMBSTONE_MS = 10 * 60_000;
  const tombstoned = (sessionId: string) => {
    const at = deletedBeforeCreate.get(sessionId);
    if (at !== undefined && Date.now() - at > TOMBSTONE_MS) deletedBeforeCreate.delete(sessionId);
    return deletedBeforeCreate.has(sessionId);
  };
  const tombstone = (sessionId: string) => {
    const now = Date.now();
    for (const [id, at] of deletedBeforeCreate) if (now - at > TOMBSTONE_MS) deletedBeforeCreate.delete(id);
    deletedBeforeCreate.set(sessionId, now);
  };

  // 建立新 session
  router.post('/', async (req, res) => {
    const userId = getUserId(req);
    const parsed = CreateSessionSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.message });
    }

    const { agentId } = parsed.data;
    if (parsed.data.sessionId && !isValidSessionId(parsed.data.sessionId)) {
      return res.status(400).json({ error: 'Invalid sessionId' });
    }
    if (parsed.data.sessionId) {
      const roles = ((req as any).auth?.roles ?? []) as string[];
      if (!roles.includes('service')) {
        return res.status(403).json({ error: 'Only trusted orchestrators may provide a sessionId' });
      }
      if (tombstoned(parsed.data.sessionId)) {
        return res.status(409).json({ error: 'Session was deleted before it was created', code: 'SESSION_DELETED' });
      }
      const existing = sessionStore.getAllBySessionId(parsed.data.sessionId);
      if (existing.length > 0) {
        const matching = sessionStore.getByAgent(parsed.data.sessionId, agentId);
        if (
          matching
          && matching.userId === userId
          && matching.mode === 'direct'
          && !isSessionClosed(matching)
          && existing.every(record => record.userId === userId && !isReadOnlySession(record))
        ) {
          return res.status(200).json(matching);
        }
        return res.status(409).json({ error: 'Session ID is already in use' });
      }
    }
    const agentRegistry = (req.app as any)._agentRegistry as AgentRegistry | undefined;
    const agentDef = agentRegistry?.get(agentId);

    if (!agentDef) {
      return res.status(404).json({ error: `Agent "${agentId}" not found` });
    }

    if (agentDef.remoteOrchestrator) {
      let createdSessionId: string | undefined;
      try {
        const remoteAgentId = agentDef.remoteAgentId ?? agentId;
        // 來源端先建立 session（取得 sessionId），再帶給遠端代理人使用（統一 ID）
        const session = await sessionStore.create({
          sessionId: parsed.data.sessionId, userId, agentId, remoteOrchestrator: agentDef.remoteOrchestrator, mode: 'direct',
        });
        createdSessionId = session.sessionId;
        const remoteResp = await fetch(`${agentDef.remoteOrchestrator}/api/sessions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-A2A-Secret': A2A_SHARED_SECRET,
            'X-Forwarded-User': userId,
          },
          body: JSON.stringify({ agentId: remoteAgentId, sessionId: session.sessionId }),
          signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs),
        });

        if (!remoteResp.ok) {
          await sessionStore.delete(session.sessionId);
          const errText = await remoteResp.text();
          if (remoteResp.status >= 500) discardUncertainSession(`${agentDef.remoteOrchestrator}/api/sessions/${session.sessionId}`, remoteHeaders(userId));
          return res.status(502).json({ error: `Remote worker error: ${errText}` });
        }

        eventLog.session('create', session.sessionId, { agent: agentId, user: userId, type: 'remote' });
        return res.status(201).json(session);
      } catch (err: any) {
        if (createdSessionId) {
          await sessionStore.delete(createdSessionId);
          discardUncertainSession(`${agentDef.remoteOrchestrator}/api/sessions/${createdSessionId}`, remoteHeaders(userId));
        }
        return res.status(502).json({ error: `Remote worker unreachable: ${err.message}` });
      }
    }

    // 若有本機 Agent HTTP Runner
    if (agentDef.endpoint) {
      let createdSessionId: string | undefined;
      try {
        // 先建立本地 session record（取得 sessionId）；跨主機時呼叫方帶入統一 ID
        const session = await sessionStore.create({
          sessionId: parsed.data.sessionId,  // 若呼叫方指定則沿用（跨主機統一 ID）
          userId,
          agentId,
          agentEndpoint: agentDef.endpoint,
          mode: 'direct',
        });
        createdSessionId = session.sessionId;


        // 在 agent runner 上建立對應的 session
        const agentResp = await fetch(`${agentDef.endpoint}/sessions`, {
          method: 'POST',
          headers: runnerAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ sessionId: session.sessionId, userId, mode: 'direct' }),
          signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs),
        });

        if (!agentResp.ok) {
          const errText = await agentResp.text();
          // 回滾本地 session
          await sessionStore.delete(session.sessionId);
          if (agentResp.status >= 500) discardUncertainSession(`${agentDef.endpoint}/sessions/${session.sessionId}`, runnerAuthHeaders());
          return res.status(502).json({ error: `Agent runner error: ${errText}` });
        }
        eventLog.session('create', session.sessionId, { agent: agentId, user: userId, type: 'local' });
        return res.status(201).json(session);
      } catch (err: any) {
        // runner 無法連線或逾時：rollback Pi session；runner 可能仍在建立，補送刪除避免孤兒
        if (createdSessionId) {
          try { await sessionStore.delete(createdSessionId); } catch { /* ignore */ }
          discardUncertainSession(`${agentDef.endpoint}/sessions/${createdSessionId}`, runnerAuthHeaders());
        }
        return res.status(502).json({ error: `Agent unreachable: ${err.message}` });
      }
    }

    return res.status(400).json({ error: `Agent "${agentId}" has no endpoint configured` });
  });

  // 列出使用者的所有 session（回傳 id 以相容 web）
  router.get('/', (req, res) => {
    const userId = getUserId(req);
    const agentIdFilter = req.query.agentId as string | undefined;
    const records = sessionStore.listByUser(userId)
      .filter(r => !isSessionClosed(r))
      .filter(r => !agentIdFilter || r.agentId === agentIdFilter);
    res.json(records.map(r => ({
      id: r.sessionId,
      sessionId: r.sessionId,
      userId: r.userId,
      agentId: r.agentId,
      mode: r.mode,
      parentSessionId: r.parentSessionId,
      parentAgentId: r.parentAgentId,
      readOnly: r.mode !== 'direct' || r.legacySharedSession === true,
      legacySharedSession: r.legacySharedSession,
      createdAt: new Date(r.createdAt).toISOString(),
      lastActiveAt: new Date(r.lastActivityAt).toISOString(),
      isCurrent: r.status === 'active',
      status: r.status,
      turnCount: r.turnCount,
      tokenUsage: r.tokenUsage,
    })));
  });

  // 取得 session 詳細
  router.get('/:id', (req, res) => {
    const userId = getUserId(req);
    const session = sessionStore.get(req.params.id);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    res.json(session);
  });

  // 刪除 session（通知本機 runner 或遠端 orchestrator 清理，再從 index 移除）
  router.delete('/:id', async (req, res) => {
    const userId = getUserId(req);
    // 取得所有共用此 sessionId 的記錄（主記錄 + 委派建立的子記錄）
    const allRecords = sessionStore.getTree(req.params.id);
    const service = ((req as import('express').Request & { auth?: { roles?: string[] } }).auth?.roles ?? []).includes('service');
    if (allRecords.length === 0 && service && isValidSessionId(req.params.id)) tombstone(req.params.id);
    if (allRecords.length === 0 || !allRecords.every(r => sessionBelongsTo(r.userId, userId))) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const parent = req.get('x-delegation-parent');
    const trustedCascade = service && parent && allRecords.some(record =>
      record.sessionId === req.params.id && record.mode === 'delegated' && record.parentSessionId === parent);
    if (allRecords.every(isReadOnlySession) && !trustedCascade) {
      return res.status(403).json({ error: 'Delete the parent session to remove delegated history' });
    }

    const failures = await removeSessionTree(sessionStore, fileService, req.params.id, userId);
    if (failures.length) {
      // The deletion is accepted and persisted; the session is hidden and retried until every target confirms.
      return res.status(202).json({
        ok: false, status: 'deleting', code: 'SESSION_DELETE_PENDING',
        error: 'Session deletion accepted; some targets have not confirmed yet and will be retried automatically',
        failures,
      });
    }
    res.json({ ok: true });
  });

  // ── REST 訊息介面（供 web ChatPage 使用）────────────────────────

  // 取得訊息歷史（從 agent runner 讀取，若不可用則回傳空陣列）
  // ?agentId= 可指定特定代理人（委派 session 每個代理人有各自的 JSONL）
  router.get('/:id/messages', async (req, res) => {
    const userId = getUserId(req);
    const sessionId = req.params.id;
    const requestAgentId = req.query.agentId as string | undefined;

    // 優先用精確記錄（agentId 指定時）；否則 fallback 到任一筆（主記錄）
    const session = getRequestedSession(sessionStore, sessionId, requestAgentId);

    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    // 跨主機 session：轉發到遠端 Orchestrator（帶上 agentId）
    if (!session.agentEndpoint && session.remoteOrchestrator) {
      try {
        const qs = `?agentId=${encodeURIComponent(getRemoteAgentId(req, session.agentId))}`;
        const r = await fetch(
          `${session.remoteOrchestrator}/api/sessions/${sessionId}/messages${qs}`,
          { headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId }, signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs) },
        );
        if (!r.ok) return res.status(502).json({ error: `Remote history returned HTTP ${r.status}` });
        const data = await r.json() as unknown;
        return res.json(Array.isArray(data) ? data : []);
      } catch (error) {
        return res.status(502).json({ error: `Remote history unavailable: ${String(error)}` });
      }
    }

    const endpoint = session.agentEndpoint;
    if (!endpoint) return res.json([]);
    try {
      const r = await fetch(`${endpoint}/sessions/${sessionId}/messages`, {
        headers: runnerAuthHeaders(),
        signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs),
      });
      if (!r.ok) return res.status(502).json({ error: `Runner history returned HTTP ${r.status}` });
      const data = await r.json() as unknown;
      return res.json(Array.isArray(data) ? data : []);
    } catch (error) {
      return res.status(502).json({ error: `Runner history unavailable: ${String(error)}` });
    }
  });

  router.get('/:id/runs/:runId', async (req, res) => {
    const session = getRequestedSession(sessionStore, req.params.id, req.query.agentId as string | undefined);
    if (!session || session.userId !== getUserId(req)) return res.status(404).json({ error: 'Session not found' });
    if (!RUN_ID_PATTERN.test(req.params.runId)) return res.status(400).json({ error: 'Invalid runId' });
    let recordedCallId: unknown;
    try {
      const recorded = await sessionStore.readRun(session.sessionId, req.params.runId);
      if (recorded.status === 'done' || recorded.status === 'error') return res.json(recorded);
      recordedCallId = recorded.callId;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error('[sessions] Failed to read run record:', error);
        return res.status(500).json({ error: 'Unable to read run state' });
      }
    }
    const remote = session.remoteOrchestrator;
    if (!remote && !session.agentEndpoint) return res.status(503).json({ error: 'Run target unavailable' });
    try {
      const response = await fetchRunState(
        session, req.params.runId,
        (await policyForRun(sessionStore, session.sessionId, req.params.runId)).connectTimeoutMs,
        remote ? getRemoteAgentId(req, session.agentId) : session.agentId,
      );
      const raw = await response.json() as Record<string, unknown>;
      if (!response.ok) return res.status(response.status).json(raw);
      // Delegation records are owned by the running delegation or the reconciler, never by a status query.
      if (!recordedCallId) {
        await persistReportedOutcome(sessionStore, session.sessionId, req.params.runId, raw)
          .catch(error => console.warn('[sessions] Unable to record reported run outcome:', error));
      }
      res.json(normalizeRunState(raw));
    } catch (error) {
      res.status(502).json({ error: `Run state is unknown: ${String(error)}`, code: 'STATE_UNAVAILABLE' });
    }
  });

  // 傳送訊息給代理人（非 SSE，同步等待）
  router.post<{ id: string }>('/:id/messages', withExecutionPolicy, async (req, res) => {
    const userId = getUserId(req);
    const session = sessionStore.get(req.params.id);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    if (isReadOnlySession(session)) return res.status(403).json({ error: 'Delegated sessions are read-only' });
    if (rejectClosedSession(session, res)) return;
    const parsed = z.object({
      content: z.string().min(1),
      runId: z.string().regex(RUN_ID_PATTERN).optional(),
      deadlineAt: z.number().int().positive().optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.message });
    const { content } = parsed.data;
    const runId = parsed.data.runId ?? nanoid();
    const policy = requestPolicy(res);
    const deadlineAt = Math.min(parsed.data.deadlineAt ?? Infinity, Date.now() + policy.runTimeoutMs);
    const remote = session.remoteOrchestrator;
    const endpoint = remote ?? session.agentEndpoint;
    if (!endpoint) return res.status(503).json({ error: 'Agent endpoint not available' });
    const lifetime = requestLifecycle(res, deadlineAt);
    const headers = remote
      ? { 'Content-Type': 'application/json', 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId }
      : runnerAuthHeaders({
          'Content-Type': 'application/json',
          'X-Delegation-Capability': issueDelegationCapability({ sessionId: session.sessionId, agentId: session.agentId, userId, runId, deadlineAt }),
        });
    let dispatched = false;
    let targetFailure = false;
    try {
      lifetime.signal.throwIfAborted();
      dispatched = true;
      const r = await fetchWithHeaderTimeout(remote ? `${endpoint}/api/messages/send` : `${endpoint}/sessions/${session.sessionId}/prompt/stream`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          message: content, sessionId: session.sessionId, agentId: getRemoteAgentId(req, session.agentId),
          runId, traceId: runId, deadlineAt, executionPolicy: policy,
        }),
      }, lifetime.signal, policy.connectTimeoutMs);
      if (!r.ok) {
        dispatched = false;
        return res.status(r.status).json({ error: await r.text(), runId });
      }
      if (!r.body) throw new StreamFailure('STREAM_INCOMPLETE', 'Missing prompt response');
      await consumeSSE(r.body, async event => {
        if (event.type === 'session_start' && event.policy) {
          await sessionStore.recordRun?.(session.sessionId, runId, { ...event, status: 'running' });
        }
        if (event.type === 'error') {
          dispatched = false;
          targetFailure = true;
          throw new StreamFailure(String(event.code ?? 'MODEL_ERROR'), String(event.message ?? 'Prompt failed'));
        }
      });
      dispatched = false;
      await sessionStore.finishRun?.(session.sessionId, runId, { status: 'done' })
        .catch(error => console.error('[sessions] Failed to record run outcome:', error));
      return res.json({ success: true, runId });
    } catch (err: unknown) {
      let stopConfirmed = false;
      const code = failureCode(err, lifetime.signal);
      if (dispatched && code !== 'TARGET_UNAVAILABLE') {
        try {
          const stopped = await fetch(remote ? `${endpoint}/api/messages/abort` : `${endpoint}/sessions/${session.sessionId}/abort`, {
            method: 'POST', headers,
            body: JSON.stringify({ sessionId: session.sessionId, agentId: getRemoteAgentId(req, session.agentId), runId, reason: code }),
            signal: AbortSignal.timeout(abortTimeoutMs(policy, remote ? 2 : 1)),
          });
          stopConfirmed = stopped.status === 200 && (await stopped.json() as { stopped?: boolean }).stopped === true;
        } catch (error) { console.warn('[sessions] STOP_UNCONFIRMED:', error); }
      }
      const errorMessage = err instanceof StreamFailure ? err.message : failureMessage(code, err);
      if (targetFailure || stopConfirmed) {
        await sessionStore.finishRun?.(session.sessionId, runId, { status: 'error', errorCode: code, errorMessage })
          .catch(error => console.error('[sessions] Failed to record run outcome:', error));
      }
      if (!res.destroyed) res.status(502).json({
        error: errorMessage, code, runId, stopConfirmed,
      });
    } finally {
      lifetime.dispose();
    }
  });

  // GET /api/sessions/:id/stats — 取得 session context 用量（proxy 到 agent runner）
  router.get('/:id/stats', async (req, res) => {
    const userId = getUserId(req);
    const agentId = req.query.agentId as string | undefined;
    const session = getRequestedSession(sessionStore, req.params.id, agentId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const emptyStats = {
      sessionId: req.params.id,
      contextUsage: null,
      contextBudget: null,
      activeContextActivity: null,
      lastPromptActivity: null,
    };

    if (session.remoteOrchestrator) {
      try {
        const r = await fetch(
          `${session.remoteOrchestrator}/api/sessions/${req.params.id}/stats`,
          { headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId }, signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs) },
        );
        if (!r.ok) return res.json(emptyStats);
        return res.json(await r.json());
      } catch {
        return res.json(emptyStats);
      }
    }

    const endpoint = session.agentEndpoint;
    if (!endpoint) return res.json(emptyStats);
    try {
      const r = await fetch(`${endpoint}/sessions/${req.params.id}/stats`, {
        headers: runnerAuthHeaders(),
        signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs),
      });
      if (!r.ok) return res.json(emptyStats);
      return res.json(await r.json());
    } catch {
      return res.json(emptyStats);
    }
  });

  // ── Workspace 檔案列表 / 下載（代理到 agent runner）────────────────────────

  // GET /api/sessions/:id/workspace  — 列出工作區檔案清單
  router.get('/:id/workspace', async (req, res) => {
    const userId = getUserId(req);
    const agentId = req.query.agentId as string | undefined;
    const session = getRequestedSession(sessionStore, req.params.id, agentId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // 跨主機 session：remoteOrchestrator 優先（委派/直連皆有可能同時有 agentEndpoint）
    if (session.remoteOrchestrator) {
      try {
        const remoteAgentId = getRemoteAgentId(req, session.agentId);
        const r = await fetch(
          `${session.remoteOrchestrator}/api/sessions/${req.params.id}/workspace?agentId=${encodeURIComponent(remoteAgentId)}`,
          { headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId }, signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs) },
        );
        if (!r.ok) throw new Error(`Workspace request failed: HTTP ${r.status}`);
        const data = await r.json() as unknown;
        if (!Array.isArray(data)) throw new Error('Invalid workspace list response');
        return res.json(data);
      } catch (error) {
        eventLog.error('workspace:list', String(error));
        return res.status(502).json({ error: 'Unable to retrieve remote workspace', code: 'WORKSPACE_UNAVAILABLE' });
      }
    }

    const endpoint = session.agentEndpoint;
    if (!endpoint) return res.status(503).json({ error: 'Workspace endpoint unavailable' });
    try {
      const r = await fetch(`${endpoint}/sessions/${req.params.id}/workspace`, {
        headers: runnerAuthHeaders(),
        signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs),
      });
      if (!r.ok) throw new Error(`Workspace request failed: HTTP ${r.status}`);
      const data = await r.json() as unknown;
      if (!Array.isArray(data)) throw new Error('Invalid workspace list response');
      return res.json(data);
    } catch (error) {
      eventLog.error('workspace:list', String(error));
      return res.status(502).json({ error: 'Unable to retrieve workspace', code: 'WORKSPACE_UNAVAILABLE' });
    }
  });

  // GET /api/sessions/:id/workspace/*  — 下載工作區內單一檔案（pipe 串流）
  router.get('/:id/workspace/*', async (req, res) => {
    const userId = getUserId(req);
    const agentId = req.query.agentId as string | undefined;
    const session = getRequestedSession(sessionStore, req.params.id, agentId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const relPath = (req.params as any)[0] as string ?? '';

    // 跨主機 session：remoteOrchestrator 優先
    if (session.remoteOrchestrator) {
      return forwardDownload(
        `${session.remoteOrchestrator}/api/sessions/${req.params.id}/workspace/${relPath}?agentId=${encodeURIComponent(getRemoteAgentId(req, session.agentId))}`,
        { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId }, res,
      );
    }

    const endpoint = session.agentEndpoint;
    if (!endpoint) return res.status(503).json({ error: 'No agent endpoint' });
    return forwardDownload(`${endpoint}/sessions/${req.params.id}/workspace/${relPath}`, runnerAuthHeaders(), res);
  });

  // ── Session-bound 檔案上傳（上傳到該 session 實際執行的主機）─────────────────────
  // POST /api/sessions/:id/files  — 本機 session 存 Pi，跨主機 session proxy 到遠端
  router.post('/:id/files', upload.single('file'), async (req, res) => {
    const userId = getUserId(req);
    const sessionId = req.params['id'] as string;
    const agentId = req.query.agentId as string | undefined;
    const session = getRequestedSession(sessionStore, sessionId, agentId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    if (isReadOnlySession(session)) return res.status(403).json({ error: 'Delegated sessions are read-only' });
    if (rejectClosedSession(session, res)) return;
    if (!req.file) return res.status(400).json({ error: 'No file provided' });
    try {
      // Checked here as well, so a cross-host session gets the same answer even from an older remote node.
      resolveUploadType(req.file.originalname, req.file.buffer);
    } catch (error) {
      if (error instanceof FilePolicyError) return res.status(415).json({ error: error.message, code: error.code });
      throw error;
    }

    // 跨主機 session：直接 proxy 到遠端，回傳遠端的 fileId（前台以此 ID 附在訊息中）
    if (session.remoteOrchestrator) {
      try {
        const form = new FormData();
        form.append('file', new Blob([new Uint8Array(req.file.buffer)], { type: req.file.mimetype }), req.file.originalname);
        form.append('sessionId', sessionId);
        const r = await fetch(`${session.remoteOrchestrator}/api/files/upload`, {
          method: 'POST',
          headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId },
          body: form as any,
          signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs),
        });
        if (!r.ok) {
          const errText = await r.text();
          // A refusal (type, size) is the user's answer; only transport/server faults are a gateway error.
          let remoteError: { error?: string; code?: string } = {};
          try { remoteError = JSON.parse(errText); } catch { /* plain text */ }
          return res.status(r.status >= 400 && r.status < 500 ? r.status : 502).json({
            error: `Remote upload failed: ${remoteError.error ?? errText}`,
            ...(remoteError.code ? { code: remoteError.code } : {}),
          });
        }
        const remoteRecord = await r.json() as { fileId: string; originalName: string; mimeType: string; sizeBytes: number };
        eventLog.file('upload', remoteRecord.fileId, { session: sessionId, location: 'remote', name: remoteRecord.originalName, size: remoteRecord.sizeBytes });
        return res.status(201).json(remoteRecord);
      } catch (err: any) {
        return res.status(502).json({ error: `Remote upload failed: ${err.message}` });
      }
    }

    // 本機 session：存到 Pi FileService
    if (!fileService) return res.status(503).json({ error: 'FileService not available' });
    try {
      const record = await fileService.saveFile({
        buffer: req.file.buffer,
        originalName: req.file.originalname,
        mimeType: req.file.mimetype,
        uploadedBy: userId,
        isShared: false,
        accessSessions: [sessionId],
      });
      eventLog.file('upload', record.fileId, { session: sessionId, location: 'local', name: record.originalName, size: record.sizeBytes });
      return res.status(201).json(record);
    } catch (err: any) {
      return res.status(400).json({ error: err.message });
    }
  });

  // GET /api/sessions/:id/files  — 回傳此 session 上傳的檔案清單
  // 跨主機 session proxy 到遠端；本機 session 直接查 FileService
  router.get('/:id/files', async (req, res) => {
    const userId = getUserId(req);
    const sessionId = req.params['id'] as string;
    const agentId = req.query.agentId as string | undefined;
    const session = getRequestedSession(sessionStore, sessionId, agentId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // 跨主機 session：proxy 到遠端 Orchestrator
    if (session.remoteOrchestrator) {
      try {
        const r = await fetch(
          `${session.remoteOrchestrator}/api/sessions/${sessionId}/files?agentId=${encodeURIComponent(getRemoteAgentId(req, session.agentId))}`,
          { headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId }, signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs) },
        );
        if (!r.ok) throw new Error(`File list request failed: HTTP ${r.status}`);
        const data = await r.json() as unknown;
        if (!Array.isArray(data)) throw new Error('Invalid file list response');
        return res.json(data);
      } catch (error) {
        eventLog.error('files:list', String(error));
        return res.status(502).json({ error: 'Unable to retrieve remote files', code: 'FILES_UNAVAILABLE' });
      }
    }

    // 本機 session：直接從 FileService 列出該 session 可存取的檔案
    if (!fileService) return res.status(503).json({ error: 'FileService unavailable' });
    return res.json(fileService.listForSession(userId, sessionId));
  });

  // GET /api/sessions/:id/files/:fileId  — session-bound 下載單一檔案
  // 跨主機 session proxy 到遠端；本機 session 直接用 FileService 讀取
  router.get('/:id/files/:fileId', async (req, res) => {
    const userId = getUserId(req);
    const { id: sessionId, fileId } = req.params as { id: string; fileId: string };
    const agentId = req.query.agentId as string | undefined;
    const session = getRequestedSession(sessionStore, sessionId, agentId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // 跨主機 session：proxy 到遠端 Orchestrator 下載
    if (session.remoteOrchestrator) {
      return forwardDownload(`${session.remoteOrchestrator}/api/files/${fileId}`, {
        'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId,
      }, res);
    }

    // 本機 session
    if (!fileService) return res.status(503).json({ error: 'FileService not available' });
    try {
      const { buffer, record } = await fileService.readFile(fileId, userId, sessionId);
      res.setHeader('Content-Type', record.mimeType);
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(record.originalName)}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(Buffer.from(buffer));
    } catch (err: any) {
      res.status(404).json({ error: err.message });
    }
  });

  // DELETE /api/sessions/:id/files/:fileId  — session-bound 刪除
  // 本機 session → 刪 Pi FileService；跨主機 session → proxy 到遠端 Orchestrator
  router.delete('/:id/files/:fileId', async (req, res) => {
    const userId = getUserId(req);
    const { id: sessionId, fileId } = req.params as { id: string; fileId: string };
    const agentId = req.query.agentId as string | undefined;
    const session = getRequestedSession(sessionStore, sessionId, agentId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    if (isReadOnlySession(session)) return res.status(403).json({ error: 'Delegated sessions are read-only' });

    // 跨主機 session： proxy 刪除到遠端
    if (session.remoteOrchestrator) {
      try {
        const r = await fetch(`${session.remoteOrchestrator}/api/files/${fileId}`, {
          method: 'DELETE',
          headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId },
          signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs),
        });
        if (!r.ok) {
          const txt = await r.text();
          return res.status(r.status).json({ error: txt });
        }
        eventLog.file('delete', fileId, { session: sessionId, location: 'remote' });
        return res.json({ ok: true });
      } catch (err: any) {
        return res.status(502).json({ error: `Remote delete failed: ${err.message}` });
      }
    }

    // 本機 session
    if (!fileService) return res.status(503).json({ error: 'FileService not available' });
    try {
      await fileService.deleteFile(fileId, userId);
      eventLog.file('delete', fileId, { session: sessionId, location: 'local' });
      return res.json({ ok: true });
    } catch (err: any) {
      return res.status(404).json({ error: err.message });
    }
  });

  // DELETE /api/sessions/:id/workspace/*  — 刪除工作區（AI 產出）內單一檔案
  // 支援 ?agentId= 路由到正確 runner；跨主機 session proxy 到遠端 Orchestrator
  router.delete('/:id/workspace/*', async (req, res) => {
    const userId = getUserId(req);
    const agentId = req.query.agentId as string | undefined;
    const session = getRequestedSession(sessionStore, req.params.id, agentId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    if (isReadOnlySession(session)) return res.status(403).json({ error: 'Delegated sessions are read-only' });

    const relPath = (req.params as any)[0] as string ?? '';

    // 跨主機 session：remoteOrchestrator 優先
    if (session.remoteOrchestrator) {
      try {
        const remoteAgentId = getRemoteAgentId(req, session.agentId);
        const r = await fetch(
          `${session.remoteOrchestrator}/api/sessions/${req.params.id}/workspace/${relPath}?agentId=${encodeURIComponent(remoteAgentId)}`,
          { method: 'DELETE', headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId }, signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs) },
        );
        if (!r.ok) return res.status(r.status).json({ error: 'Delete failed' });
        return res.json({ ok: true });
      } catch (err: any) {
        return res.status(502).json({ error: err.message });
      }
    }

    const endpoint = session.agentEndpoint;
    if (!endpoint) return res.status(503).json({ error: 'No agent endpoint' });
    try {
      const r = await fetch(
        `${endpoint}/sessions/${req.params.id}/workspace/${relPath}`,
        { method: 'DELETE', headers: runnerAuthHeaders(), signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs) },
      );
      if (!r.ok) return res.status(r.status).json({ error: 'Delete failed' });
      return res.json({ ok: true });
    } catch (err: any) {
      return res.status(502).json({ error: err.message });
    }
  });

  return router;
}
