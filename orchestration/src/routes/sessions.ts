/**
 * /api/sessions  路由
 *
 * POST /api/sessions              建立新 session（代理到 agent endpoint）
 * GET  /api/sessions              列出使用者的所有 session
 * GET  /api/sessions/:id          取得 session 詳細
 * DELETE /api/sessions/:id        刪除對話與委派子樹，等待各端確認
 */

import { Router } from 'express';
import { buildSessionObservationRouter } from '../workspace/session-observation.js';
import { sessionUsage } from '../session/session-usage.js';
import { z } from 'zod';
import { singleFileUpload } from '../utils/upload.js';
import fetch from 'node-fetch';
import { getUserAccount, getUserId } from '../middleware/auth.js';
import { MAX_FILE_SIZE_BYTES, SESSION_MAX_AGE_DAYS } from '../config.js';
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
import { workspaceUiStore, retainWorkspaceSession, workspaceSessionId } from '../workspace/ui-store.js';
import { withExecutionPolicy, requestPolicy, readNodePolicy, policyForRun } from '../orchestrator/execution-policy.js';
import { abortTimeoutMs, failureMessage } from '../utils/execution-policy.js';
import { consumeSSE, StreamFailure } from '../utils/sse.js';
import { a2aSessionStats, a2aTranscript, directA2AClient, ensureRemoteContext, resolveSessionBinding, sessionManagement, sessionBindingFromCard } from '../a2a/session-client.js';
import { fetchAgentCard } from '../a2a/card.js';

const upload = singleFileUpload(MAX_FILE_SIZE_BYTES);

/** Only the authenticated owner may access a Session. */
function sessionBelongsTo(sessionUserId: string | undefined, requestUserId: string): boolean {
  if (!sessionUserId) return false;
  return sessionUserId === requestUserId;
}
import type { AgentRegistry } from '../orchestrator/agent-registry.js';

function getRequestedSession(sessionStore: SessionStore, sessionId: string, agentId?: string) {
  return agentId ? sessionStore.getByAgent(sessionId, agentId) : sessionStore.get(sessionId);
}

function isReadOnlySession(session: { mode: string; legacySharedSession?: boolean }): boolean {
  return session.mode !== 'direct' || session.legacySharedSession === true;
}

/** A record served by another host; only A2A-bound Sessions can still reach it. */
function isRemoteRecord(session: SessionRecord): boolean {
  return !session.agentEndpoint;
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

const CreateSessionSchema = z.object({
  agentId: z.string().min(1),
  sessionId: z.string().optional(), // 跨主機時可由呼叫方指定（統一 ID）
});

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
  const identity = sessionId + '\0' + userId;
  const running = inFlightDeletions.get(identity);
  if (running) return running;
  const attempt = removeSessionTreeOnce(sessionStore, fileService, sessionId, userId)
    .finally(() => inFlightDeletions.delete(identity));
  inFlightDeletions.set(identity, attempt);
  return attempt;
}

async function removeSessionTreeOnce(
  sessionStore: SessionStore, fileService: FileService | undefined, sessionId: string, userId: string,
): Promise<string[]> {
  const allRecords = await sessionStore.markDeleting(sessionId, userId);
  if (!allRecords.length) return [];
  const failures: string[] = [];
  try {
    const targets = new Set(allRecords.map(record => workspaceSessionId(record.agentId, record.sessionId)));
    const cleanup = await workspaceUiStore.sweep(id => retainWorkspaceSession(sessionStore, id), targets);
    if (cleanup.errors.length) failures.push('Workspace presentation cleanup could not be confirmed');
  } catch (error) {
    failures.push('Workspace presentation cleanup failed: ' + String(error));
  }
  for (const r of allRecords) {
    if (r.voiceContext) continue;
    if (!r.agentEndpoint && !r.a2a && !r.a2aCleanup) {
      try {
        if (!r.a2aCardUrl) throw new Error('No remote deletion endpoint was recorded');
        const target = await fetchAgentCard(r.a2aCardUrl, AbortSignal.timeout(readNodePolicy().connectTimeoutMs));
        const binding = sessionBindingFromCard(target, r.sessionId, 'delegated');
        await sessionStore.bindA2ACleanup(r.sessionId, r.agentId, binding, true);
      } catch (error) {
        failures.push(r.agentId + ': remote deletion cannot be confirmed: ' + String(error));
        continue;
      }
    }
    if (r.a2a || r.a2aCleanup) {
      try {
        const response = await sessionManagement(r, 'delete', 'DELETE', '', undefined, readNodePolicy().connectTimeoutMs);
        const result = await response.json() as { status?: unknown };
        if (response.status !== 200 || result.status !== 'deleted') {
          failures.push(`${r.agentId}: remote deletion is not confirmed (HTTP ${response.status})`);
        }
      } catch (error) {
        failures.push(`${r.agentId}: ${String(error)}`);
      }
      continue;
    }
    if (!r.agentEndpoint) {
      failures.push(r.agentId + ': remote deletion endpoint is unavailable');
      continue;
    }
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
  if (failures.length) {
    console.warn(`[sessions] Cleanup of ${sessionId} incomplete; will retry:`, failures);
    await sessionStore.recordDeletionAttempt(sessionId, failures, userId);
    return failures;
  }
  eventLog.session('delete', sessionId);
  const removedIds = allRecords.map(record => record.sessionId);
  await sessionStore.delete(sessionId, userId);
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
 * after SESSION_MAX_AGE_DAYS idle only when its recorded source node explicitly confirms the parent is gone
 * or being deleted; an unreachable source, or a child without a recorded source, is kept.
 */
export async function purgeOrphanedDelegations(
  sessionStore: SessionStore, fileService: FileService | undefined,
): Promise<number> {
  const cutoff = Date.now() - SESSION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  const candidates = sessionStore.orphanedDelegations(cutoff);
  if (!candidates.length) return 0;
  const timeoutMs = readNodePolicy().connectTimeoutMs;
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
    const origins = record.originOrchestrator ? [record.originOrchestrator] : [];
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

async function fetchRunState(session: SessionRecord, runId: string, timeoutMs: number) {
  if (!session.agentEndpoint) throw new Error('Run target unavailable');
  return fetch(`${session.agentEndpoint}/sessions/${session.sessionId}/runs/${runId}`, {
    headers: runnerAuthHeaders(),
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
export async function reconcileRuns(sessionStore: SessionStore, processStartedAt: number): Promise<number> {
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
      if (session.a2a && record.transport === 'a2a' && typeof record.message === 'string') {
        await directA2AClient(sessionStore).send(session, record.message, runId, Number(record.deadlineAt), policy, () => {}, -1, {
          kind: record.kind === 'compaction' ? 'compaction' : 'prompt',
          ...(typeof record.customInstructions === 'string' ? { customInstructions: record.customInstructions } : {}),
        });
        continue;
      }
      if (!session.agentEndpoint) {
        // A cross-host run without an A2A binding has no queryable target any more.
        await sessionStore.finishRun(sessionId, runId, {
          status: 'error', errorCode: 'INTERRUPTED', errorMessage: 'The run target is not reachable through A2A',
        });
        settled++;
        continue;
      }
      const response = await fetchRunState(session, runId, readNodePolicy().connectTimeoutMs);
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
  router.use(buildSessionObservationRouter(sessionStore));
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
      if (sessionStore.wasDeleted(parsed.data.sessionId)) {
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

    if (agentDef.a2a?.cardUrl && !agentDef.endpoint) {
      let created: SessionRecord | undefined;
      try {
        const sessionId = parsed.data.sessionId ?? nanoid(16);
        const binding = await resolveSessionBinding(agentDef, sessionId, AbortSignal.timeout(readNodePolicy().connectTimeoutMs));
        created = await sessionStore.create({
          sessionId, userId, agentId, mode: 'direct', status: 'creating',
          a2a: binding, a2aCardUrl: binding.cardUrl,
        });
        await ensureRemoteContext(sessionStore, created, readNodePolicy().connectTimeoutMs);
        return res.status(201).json(created);
      } catch (error) {
        eventLog.error('a2a:context-create', String(error));
        // A timeout is uncertain: retain creating/binding so deletion and retry use the same context.
        return res.status(502).json({
          code: 'A2A_SESSION_CREATE_FAILED',
          error: error instanceof Error ? error.message : String(error),
          ...(created ? { sessionId: created.sessionId, status: created.status } : {}),
        });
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
    res.json(records.map(r => {
      const parent = r.parentSessionId && r.parentAgentId
        ? sessionStore.getByAgent(r.parentSessionId, r.parentAgentId) : undefined;
      const voiceParent = parent?.voiceContext && parent.userId === userId ? parent : undefined;
      return {
      id: r.sessionId,
      sessionId: r.sessionId,
      userId: r.userId,
      agentId: r.agentId,
      mode: r.mode,
      parentSessionId: r.parentSessionId,
      parentAgentId: r.parentAgentId,
      ...(voiceParent ? {
        displayParentSessionId: voiceParent.parentSessionId, displayParentAgentId: voiceParent.parentAgentId,
      } : {}),
      readOnly: r.mode !== 'direct' || r.legacySharedSession === true,
      legacySharedSession: r.legacySharedSession,
      createdAt: new Date(r.createdAt).toISOString(),
      lastActiveAt: new Date(r.lastActivityAt).toISOString(),
      isCurrent: r.status === 'active',
      status: r.status,
      turnCount: r.turnCount,
      tokenUsage: r.tokenUsage,
      };
    }));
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
    const allRecords = sessionStore.getTree(req.params.id, userId);
    const service = ((req as import('express').Request & { auth?: { roles?: string[] } }).auth?.roles ?? []).includes('service');
    if (allRecords.length === 0 && service && isValidSessionId(req.params.id)) {
      try {
        await sessionStore.markDeleted(req.params.id);
      } catch (error) {
        console.error('[sessions] Could not persist Session tombstone:', error);
        return res.status(500).json({ error: 'Unable to persist Session deletion state', code: 'TOMBSTONE_UNAVAILABLE' });
      }
    }
    if (allRecords.length === 0 || !allRecords.every(r => sessionBelongsTo(r.userId, userId))) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const parent = req.get('x-delegation-parent');
    const trustedCascade = service && parent && allRecords.some(record =>
      record.sessionId === req.params.id && record.mode === 'delegated' && record.parentSessionId === parent);
    if (allRecords.every(isReadOnlySession) && !trustedCascade) {
      return res.status(403).json({ error: 'Delete the parent session to remove delegated history' });
    }

    try {
      for (const id of new Set(allRecords.map(record => record.sessionId))) await sessionStore.markDeleted(id);
    } catch (error) {
      console.error('[sessions] Could not persist Session tree tombstones:', error);
      return res.status(500).json({ error: 'Unable to persist Session deletion state', code: 'TOMBSTONE_UNAVAILABLE' });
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
    if (session.a2a) {
      try { return res.json(await a2aTranscript(session)); }
      catch (error) {
        eventLog.error('a2a:transcript', String(error));
        return res.status(500).json({ error: 'Unable to read Session transcript' });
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
      if (session.a2a && recorded.transport === 'a2a') return res.json(recorded);
      if (recorded.status === 'done' || recorded.status === 'error') return res.json(recorded);
      recordedCallId = recorded.callId;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error('[sessions] Failed to read run record:', error);
        return res.status(500).json({ error: 'Unable to read run state' });
      }
    }
    if (!session.agentEndpoint) return res.status(503).json({ error: 'Run target unavailable' });
    try {
      const response = await fetchRunState(
        session, req.params.runId,
        (await policyForRun(sessionStore, session.sessionId, req.params.runId)).connectTimeoutMs,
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
    if (session.a2a) {
      try {
        let terminal: Record<string, unknown> | undefined;
        await directA2AClient(sessionStore).send(session, content, runId, deadlineAt, policy, event => {
          if (event.type === 'done' || event.type === 'error') terminal = event;
        }, -1, { userAccount: getUserAccount(req) });
        if (terminal?.type !== 'done') return res.status(502).json({ error: terminal?.message ?? 'A2A Run result is unconfirmed', code: terminal?.code ?? 'STATE_UNAVAILABLE', runId });
        return res.json({ success: true, runId });
      } catch (error) {
        eventLog.error('a2a:direct-send', String(error));
        return res.status(502).json({ error: 'A2A message failed', runId });
      }
    }
    const endpoint = session.agentEndpoint;
    if (!endpoint) return res.status(503).json({ error: 'Agent endpoint not available', code: 'TARGET_UNAVAILABLE' });
    const lifetime = requestLifecycle(res, deadlineAt);
    const headers = runnerAuthHeaders({
      'Content-Type': 'application/json',
      'X-Delegation-Capability': issueDelegationCapability({ sessionId: session.sessionId, agentId: session.agentId, userId, userAccount: getUserAccount(req), runId, deadlineAt }),
    });
    let dispatched = false;
    let targetFailure = false;
    try {
      lifetime.signal.throwIfAborted();
      dispatched = true;
      const r = await fetchWithHeaderTimeout(`${endpoint}/sessions/${session.sessionId}/prompt/stream`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          message: content, sessionId: session.sessionId, agentId: session.agentId,
          runId, traceId: runId, deadlineAt, executionPolicy: policy, verifiedAccount: getUserAccount(req),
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
          const stopped = await fetch(`${endpoint}/sessions/${session.sessionId}/abort`, {
            method: 'POST', headers,
            body: JSON.stringify({ sessionId: session.sessionId, agentId: session.agentId, runId, reason: code }),
            signal: AbortSignal.timeout(abortTimeoutMs(policy, 1)),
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

  // Read stored totals separately from a loaded Runner's current context.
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

    let usage: Awaited<ReturnType<typeof sessionUsage>>;
    try { usage = await sessionUsage(sessionStore, session); }
    catch (error) {
      eventLog.error('session:usage', String(error));
      return res.status(503).json({ error: 'Session usage unavailable', code: 'USAGE_UNAVAILABLE' });
    }
    const storedStats = { ...emptyStats, ...usage };

    if (session.a2a) {
      try { return res.json({ ...await a2aSessionStats(session), ...usage }); }
      catch (error) {
        eventLog.error('a2a:stats', String(error));
        return res.status(500).json({ error: 'Unable to read Session usage' });
      }
    }

    const endpoint = session.agentEndpoint;
    if (!endpoint || req.query.live === '0') return res.json(storedStats);
    try {
      // Runtime v1 advertises read-only stats. Older stats handlers can restore
      // Sessions, so do not call them merely to paint a token indicator.
      const observed = await fetch(`${endpoint}/sessions/${encodeURIComponent(session.sessionId)}/runtime`, {
        headers: runnerAuthHeaders(), signal: AbortSignal.timeout(3000), redirect: 'error',
      });
      if (!observed.ok) return res.json(storedStats);
      const runtime = await observed.json() as { version?: unknown; loaded?: unknown };
      if (runtime.version !== 1 || runtime.loaded !== true) return res.json(storedStats);
      const r = await fetch(`${endpoint}/sessions/${req.params.id}/stats`, {
        headers: runnerAuthHeaders(),
        signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs),
        redirect: 'error',
      });
      if (!r.ok) return res.json(storedStats);
      return res.json({ ...await r.json() as Record<string, unknown>, ...usage });
    } catch {
      return res.json(storedStats);
    }
  });


  // Compatibility URLs now resolve the shared user file tree on this node, never a Runner.
  router.use('/:id', (req, res, next) => {
    if (!/\/(workspace|files)(\/|$)/.test(req.path)) return next();
    const session = getRequestedSession(sessionStore, req.params.id, req.query.agentId as string | undefined);
    if (!session || !sessionBelongsTo(session.userId, getUserId(req))) return res.status(404).json({ error: 'Session not found' });
    if (req.method !== 'GET' && isReadOnlySession(session)) return res.status(403).json({ error: 'Delegated sessions are read-only' });
    if (req.method !== 'GET' && rejectClosedSession(session, res)) return;
    next();
  });
  const fileFailure = (res: import('express').Response, error: any) => res.status(error.status ?? (error instanceof FilePolicyError ? 415 : 404)).json({ error: error.message, code: error.code });
  router.get('/:id/workspace', async (req, res) => {
    try {
      if (!fileService) return res.status(503).json({ error: 'FileService unavailable' });
      const files = await fileService.listByUser(getUserId(req));
      res.json(files.map(file => ({ name: file.originalName, relativePath: file.relativePath, size: file.sizeBytes, modifiedAt: file.uploadedAt, fileRef: file.fileRef })));
    } catch (error) { fileFailure(res, error); }
  });
  router.get('/:id/workspace/*', async (req, res) => {
    try {
      if (!fileService) return res.status(503).json({ error: 'FileService unavailable' });
      const record = await fileService.describePath((req.params as any)[0], getUserId(req));
      const file = await fileService.readFile(record.fileId, getUserId(req));
      res.setHeader('Content-Type', file.record.mimeType);
      res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(file.record.originalName) + '"');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(file.buffer);
    } catch (error) { fileFailure(res, error); }
  });
  router.delete('/:id/workspace/*', async (req, res) => {
    try {
      if (!fileService) return res.status(503).json({ error: 'FileService unavailable' });
      const record = await fileService.describePath((req.params as any)[0], getUserId(req));
      await fileService.deleteFile(record.fileId, getUserId(req));
      res.json({ ok: true });
    } catch (error) { fileFailure(res, error); }
  });
  router.post('/:id/files', upload, async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file provided' });
    try {
      if (!fileService) return res.status(503).json({ error: 'FileService unavailable' });
      const record = await fileService.saveFile({
        buffer: req.file.buffer, originalName: req.file.originalname, uploadedBy: getUserId(req),
        relativePath: typeof req.body.relativePath === 'string' ? req.body.relativePath : undefined,
        overwrite: req.body.overwrite === 'true',
      });
      res.status(201).json(record);
    } catch (error) { fileFailure(res, error); }
  });
  router.get('/:id/files', async (req, res) => {
    try {
      if (!fileService) return res.status(503).json({ error: 'FileService unavailable' });
      res.json(await fileService.listByUser(getUserId(req)));
    } catch (error) { fileFailure(res, error); }
  });
  router.get('/:id/files/:fileId', async (req, res) => {
    try {
      if (!fileService) return res.status(503).json({ error: 'FileService unavailable' });
      const { buffer, record } = await fileService.readFile(req.params.fileId, getUserId(req));
      res.setHeader('Content-Type', record.mimeType);
      res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(record.originalName) + '"');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(buffer);
    } catch (error) { fileFailure(res, error); }
  });
  router.delete('/:id/files/:fileId', async (req, res) => {
    try {
      if (!fileService) return res.status(503).json({ error: 'FileService unavailable' });
      await fileService.deleteFile(req.params.fileId, getUserId(req));
      res.json({ ok: true });
    } catch (error) { fileFailure(res, error); }
  });

  return router;
}
