import { Router } from 'express';
import fetch from 'node-fetch';
import { z } from 'zod';
import { getUserId } from '../middleware/auth.js';
import { runnerAuthHeaders } from '../utils/runner-auth.js';
import { isSessionClosed, type SessionStore } from '../session/session-store.js';
import { sessionManagement } from '../a2a/session-client.js';
import type { SessionRecord } from '../types.js';

const run = z.object({ runId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), kind: z.enum(['prompt', 'compaction']), deadlineAt: z.number().finite() });
const snapshot = z.object({
  version: z.literal(1), observedAt: z.number().finite(), availability: z.literal('available'),
  state: z.enum(['idle', 'running', 'cancelling']), loaded: z.boolean(), activeRun: run.nullable(),
  model: z.object({ id: z.string(), name: z.string().optional(), provider: z.string(), contextWindow: z.number().optional() }).nullable(),
  thinkingLevel: z.string().nullable(),
  capabilities: z.object({ resolved: z.boolean(), tools: z.array(z.object({ name: z.string(), description: z.string(), parameters: z.record(z.unknown()) })).max(256) }),
  queues: z.object({ supported: z.boolean(), scope: z.literal('user'), steering: z.array(z.string()).max(256), followUp: z.array(z.string()).max(256) }),
});

function emptyObservation(availability: 'unavailable' | 'unsupported' | 'available') {
  return { version: 1, observedAt: Date.now(), availability, state: 'unknown' as string, loaded: false, activeRun: null as z.infer<typeof run> | null,
    model: null, thinkingLevel: null, capabilities: { resolved: false, tools: [] }, queues: { supported: false, scope: 'user', steering: [], followUp: [] } };
}

/** Pure observation of pinned targets + the existing Run ledger. No prompt/create/restore calls. */
export async function observeOwnedSession(store: SessionStore, session: SessionRecord) {
  const readOnly = session.mode !== 'direct' || !!session.legacySharedSession;
  const closed = isSessionClosed(session) || session.status === 'creating';
  let value: z.infer<typeof snapshot> | ReturnType<typeof emptyObservation> = emptyObservation('unavailable');
  let pending: Awaited<ReturnType<SessionStore['pendingSessionRuns']>> = [];
  const signal = AbortSignal.timeout(3000);
  if (!closed) try {
    pending = await store.pendingSessionRuns(session.sessionId, session.agentId);
    if (session.agentEndpoint) {
      const response = await fetch(`${session.agentEndpoint.replace(/\/+$/, '')}/sessions/${encodeURIComponent(session.sessionId)}/runtime`, {
        headers: runnerAuthHeaders(), signal, redirect: 'error',
      });
      if (response.ok) value = snapshot.parse(await response.json());
      else if (response.status === 404) {
        // Compatibility with deployed Runners that predate the observation view.
        // Their existing GET reads memory only, and its real lock is authoritative.
        const legacy = await fetch(`${session.agentEndpoint.replace(/\/+$/, '')}/sessions/${encodeURIComponent(session.sessionId)}`, {
          headers: runnerAuthHeaders(), signal, redirect: 'error',
        });
        if (legacy.ok) {
          const info = await legacy.json() as { busy?: boolean; runId?: string; userId?: string };
          if (info.userId !== session.userId || typeof info.busy !== 'boolean') throw new Error('Invalid runtime identity');
          value = emptyObservation('unsupported'); value.state = info.busy ? 'running' : 'idle'; value.loaded = true;
          if (info.runId && run.shape.runId.safeParse(info.runId).success) value.activeRun = { runId: info.runId, kind: pending.find(item => item.runId === info.runId)?.kind === 'compaction' ? 'compaction' : 'prompt', deadlineAt: 0 };
        }
      }
    } else if (session.a2a?.profile === 'standard') {
      // Only our outstanding turn is observable, not the peer's model, tools or queues.
      value = emptyObservation('available');
      value.state = pending.length ? 'running' : 'idle';
    } else if (session.a2a?.observationVersion === 1) {
      const response = await sessionManagement(session, 'read', 'GET', '/runtime', undefined, 3000);
      if (response.ok) value = snapshot.parse(await response.json());
    } else if (session.a2a) {
      const response = await sessionManagement(session, 'read', 'GET', '', undefined, 3000);
      const context = await response.json() as { status?: string };
      value = emptyObservation('unsupported');
      if (response.ok && context.status === 'active' && !pending.length) value.state = 'idle';
    } else {
      value = emptyObservation('unsupported');
      // A delegated cleanup grant grants no read/control access. Its origin
      // ledger still records completion; do not label settled children busy forever.
      if (readOnly && !pending.length) value.state = 'idle';
    }

    // A target being idle does not settle an unresolved A2A operation. Local
    // persisted Runs can be checked without loading their AgentSession.
    if (value.state === 'idle' && pending.length) {
      if (pending.length > 4) value.state = 'unknown';
      else for (const record of pending) {
        if (!session.agentEndpoint || record.transport === 'a2a') { value.state = 'unknown'; break; }
        const response = await fetch(`${session.agentEndpoint.replace(/\/+$/, '')}/sessions/${encodeURIComponent(session.sessionId)}/runs/${record.runId}`, {
          headers: runnerAuthHeaders(), signal, redirect: 'error',
        });
        const result = await response.json() as { status?: string };
        if (!response.ok || !['succeeded', 'failed', 'cancelled', 'timed_out', 'interrupted'].includes(result.status ?? '')) { value.state = 'unknown'; break; }
      }
    }
  } catch { value = emptyObservation('unavailable'); }
  if (value.state !== 'idle' && !value.activeRun && pending.length === 1) value.activeRun = {
    runId: pending[0].runId, kind: pending[0].kind === 'compaction' ? 'compaction' : 'prompt', deadlineAt: Number(pending[0].deadlineAt) || 0,
  };
  // Never synthesize an idle state when the lock exists but no Run is identifiable.
  if (value.state === 'running' && !value.activeRun) value.state = 'unknown';
  const writable = !readOnly && !closed && !isSessionClosed(session);
  const activePrompt = writable && value.state === 'running' && value.activeRun?.kind === 'prompt';
  const managed = session.a2a?.profile !== 'standard';
  return { ...value, sessionId: session.sessionId, agentId: session.agentId, lifecycle: session.status, readOnly,
    controls: { prompt: writable && value.state === 'idle', compact: managed && writable && value.state === 'idle',
      abort: managed && writable && !!value.activeRun && value.state !== 'idle', steer: managed && !!activePrompt, followUp: managed && !!activePrompt, recall: false } };
}

export function buildSessionObservationRouter(store: SessionStore) {
  const router = Router();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  const owned = (id: string, agentId: string, userId: string) => {
    const session = store.getByAgent(id, agentId);
    return session && session.userId === userId && !session.executionContext ? session : undefined;
  };
  router.get('/:id/runtime', async (req, res) => {
    const session = owned(req.params.id, String(req.query.agentId ?? ''), getUserId(req));
    if (!session) return res.status(404).json({ error: 'Session not found' });
    res.json(await observeOwnedSession(store, session));
  });
  router.post('/runtime', async (req, res) => {
    const parsed = z.object({ sessions: z.array(z.object({ sessionId: z.string().min(1), agentId: z.string().min(1) })).max(32) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Expected up to 32 Session identities' });
    const sessions = parsed.data.sessions.map(item => owned(item.sessionId, item.agentId, getUserId(req)));
    // Validate the whole batch before contacting any Runner.
    if (sessions.some(item => !item)) return res.status(404).json({ error: 'Session not found' });
    const results: Awaited<ReturnType<typeof observeOwnedSession>>[] = [];
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(4, sessions.length) }, async () => {
      while (index < sessions.length) { const position = index++; results[position] = await observeOwnedSession(store, sessions[position]!); }
    }));
    res.json({ sessions: results });
  });
  return router;
}
