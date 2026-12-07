import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Role, TaskState } from '@a2a-js/sdk';
import { a2aAddress, fetchAgentCard, pinnedCard } from './card.js';
import { ClientFactory, RestTransportFactory } from '@a2a-js/sdk/client';
import { A2A_SHARED_SECRET, ORCHESTRATOR_BASE_URL, SESSION_ROOT, STORAGE_DOMAIN_ID } from '../config.js';
import { SHARED_FILES_EXTENSION, type FileReference, type StorageBinding } from '../files/shared-storage.js';
import type { AgentDefinition, SessionA2ABinding, SessionRecord, TokenUsage } from '../types.js';
import { isSessionClosed, type SessionStore } from '../session/session-store.js';
import type { ExecutionPolicy } from '../utils/execution-policy.js';
import { StreamFailure } from '../utils/sse.js';
import { RUN_ID_PATTERN } from '../utils/request-lifecycle.js';
import { eventLog } from '../logger.js';
import { clientBudgets } from '../utils/execution-policy.js';

export const SESSION_EXTENSION = 'urn:agent-bot:session:v1';
type Event = Record<string, unknown>;
type Send = (event: Event, sequence: number) => void;

export interface SessionGrant {
  mode?: 'delegated';
  storageBinding?: StorageBinding;
  issuer: string;
  subject: string;
  userAccount?: string;
  audience: string;
  contextId: string;
  scope: string;
  expiresAt: number;
}

export function verifySessionGrant(token: string, audience: string, contextId?: string, scope?: string): SessionGrant {
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra || token.length > 4096) throw new StreamFailure('GRANT_INVALID', 'Invalid Session grant');
  const actual = Buffer.from(signature, 'base64url');
  const expected = createHmac('sha256', A2A_SHARED_SECRET).update(payload).digest();
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new StreamFailure('GRANT_INVALID', 'Invalid Session grant signature');
  let value: unknown;
  try { value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
  catch { throw new StreamFailure('GRANT_INVALID', 'Invalid Session grant payload'); }
  const grant = value as SessionGrant | null;
  if (!grant || typeof grant !== 'object'
    || typeof grant.issuer !== 'string' || !grant.issuer
    || typeof grant.subject !== 'string' || !grant.subject
    || (grant.userAccount !== undefined && (grant.scope !== 'send' || typeof grant.userAccount !== 'string'
      || !grant.userAccount || grant.userAccount.length > 200 || grant.userAccount.trim() !== grant.userAccount
      || /[\x00-\x1f\x7f]/.test(grant.userAccount)))
    || (grant.mode !== undefined && grant.mode !== 'delegated')
    || grant.audience !== audience
    || typeof grant.contextId !== 'string' || (contextId !== undefined && grant.contextId !== contextId)
    || typeof grant.scope !== 'string' || (scope !== undefined && grant.scope !== scope)
    || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now() || grant.expiresAt > Date.now() + 300_000) {
    throw new StreamFailure('GRANT_INVALID', 'Session grant does not authorize this operation');
  }
  if (grant.storageBinding && (grant.storageBinding.storageDomainId !== STORAGE_DOMAIN_ID || typeof grant.storageBinding.storageUserId !== 'string' || !grant.storageBinding.storageUserId)) throw new StreamFailure('GRANT_INVALID', 'Storage binding does not match this node');
  return grant;
}

export function managedOwnerId(issuer: string, subject: string): string {
  return `a2a-${createHash('sha256').update(`${issuer}\0${subject}`).digest('base64url')}`;
}

interface DirectRun extends Event {
  fileRefs?: FileReference[];
  transport: 'a2a';
  runId: string;
  operationId: string;
  agentId: string;
  userId: string;
  userAccount?: string;
  message: string;
  kind: 'prompt' | 'compaction';
  customInstructions?: string;
  requestKey: string;
  deadlineAt: number;
  policy: ExecutionPolicy;
  taskId?: string;
  status: 'running' | 'done' | 'error';
  startedAt: number;
  finishedAt?: number;
  errorCode?: string;
  errorMessage?: string;
  events: Event[];
  lastRemoteSequence: number;
  remoteTerminal?: Event;
}

export function sessionGrant(binding: SessionA2ABinding, userId: string, scope: string, storageUserId = userId, userAccount?: string): string {
  const payload = Buffer.from(JSON.stringify({
    ...(binding.mode ? { mode: binding.mode } : {}),
    issuer: ORCHESTRATOR_BASE_URL,
    subject: userId,
    ...(scope === 'send' && userAccount ? { userAccount } : {}),
    audience: binding.agentId,
    contextId: binding.contextId,
    scope,
    expiresAt: Date.now() + 120_000,
    ...(binding.storageDomainId === STORAGE_DOMAIN_ID ? { storageBinding: { storageDomainId: STORAGE_DOMAIN_ID, storageUserId } } : {}),
  })).toString('base64url');
  return `${payload}.${createHmac('sha256', A2A_SHARED_SECRET).update(payload).digest('base64url')}`;
}

export async function resolveSessionBinding(agent: AgentDefinition, contextId: string, signal: AbortSignal): Promise<SessionA2ABinding> {
  if (!agent.a2a?.cardUrl) throw new StreamFailure('TARGET_INCOMPATIBLE', 'Agent has no a2a.cardUrl');
  return sessionBindingFromCard(await fetchAgentCard(agent.a2a.cardUrl, signal), contextId);
}

export function sessionBindingFromCard(
  target: Awaited<ReturnType<typeof fetchAgentCard>>, contextId: string, mode?: 'delegated',
): SessionA2ABinding {
  const { cardUrl, card, interfaceUrl } = target;
  const origin = new URL(cardUrl).origin;
  const extension = card.capabilities?.extensions.find(item => item.uri === SESSION_EXTENSION);
  const params = extension?.params;
  const shared = card.capabilities?.extensions.find(item => item.uri === SHARED_FILES_EXTENSION);
  const storageDomainId = typeof shared?.params?.storageDomainId === 'string' ? shared.params.storageDomainId : undefined;
  if (!mode && storageDomainId && storageDomainId !== STORAGE_DOMAIN_ID) throw new StreamFailure('STORAGE_DOMAIN_MISMATCH', 'Remote Agent uses a different shared storage domain');
  if (!card.capabilities?.streaming || params?.profile !== 'agent-bot-session-v1' || typeof params.agentId !== 'string' || !params.agentId) {
    throw new StreamFailure('TARGET_INCOMPATIBLE', 'Agent does not support the Agent Bot Session v1 profile');
  }
  if (mode === 'delegated' && params.delegatedDeletion !== true) {
    throw new StreamFailure('TARGET_INCOMPATIBLE', 'Remote Agent does not support delegated context deletion');
  }
  const security = card.securitySchemes.runnerService?.scheme;
  if (security?.$case !== 'apiKeySecurityScheme' || security.value.name.toLowerCase() !== 'x-a2a-secret' || security.value.location !== 'header') {
    throw new StreamFailure('TARGET_INCOMPATIBLE', 'Agent authentication scheme is not supported by this credential provider');
  }
  return {
    ...(mode ? { mode } : {}),
    profile: 'agent-bot-session-v1',
    ...(params.observationVersion === 1 ? { observationVersion: 1 as const } : {}),
    cardUrl,
    interfaceUrl,
    managementUrl: a2aAddress(params.baseUrl, origin),
    contextId,
    agentId: params.agentId,
    ...(storageDomainId ? { storageDomainId } : {}),
  };
}

export async function sessionManagement(
  session: SessionRecord,
  scope: 'create' | 'read' | 'delete' | 'cancel' | 'send',
  method: string,
  suffix = '',
  body?: unknown,
  timeoutMs = 10_000,
): Promise<Response> {
  const binding = session.a2a ?? session.a2aCleanup;
  if (!binding) throw new Error('Session has no A2A binding');
  return fetch(`${binding.managementUrl}/contexts/${encodeURIComponent(binding.contextId)}${suffix}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-A2A-Secret': A2A_SHARED_SECRET,
      'X-Agent-Bot-Grant': sessionGrant(binding, session.userId, scope, session.storageUserId ?? session.userId),
      'Idempotency-Key': binding.contextId,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export async function ensureRemoteContext(store: SessionStore, session: SessionRecord, timeoutMs: number): Promise<void> {
  if (isSessionClosed(session)) throw new StreamFailure('SESSION_CLOSED', 'Session is being deleted or archived');
  const response = await sessionManagement(session, 'create', 'PUT', '', { mode: 'direct' }, timeoutMs);
  const result = await response.json() as { status?: unknown; error?: unknown };
  if (response.status !== 200 || result.status !== 'active') {
    throw new StreamFailure('SESSION_CREATE_FAILED', `Remote context is not ready (HTTP ${response.status}): ${String(result.error ?? result.status)}`);
  }
  await store.activateA2ASession(session.sessionId, session.agentId);
}

export class DirectA2AClient {
  private readonly jobs = new Map<string, { requestKey: string; listeners: Set<Send>; run?: DirectRun; done: Promise<void> }>();

  constructor(private readonly store: SessionStore) {}

  async send(
    session: SessionRecord,
    message: string,
    runId: string,
    deadlineAt: number,
    policy: ExecutionPolicy,
    send: Send,
    after = -1,
    options: { kind?: 'prompt' | 'compaction'; customInstructions?: string; subscriberSignal?: AbortSignal; fileRefs?: FileReference[]; userAccount?: string } = {},
  ): Promise<void> {
    if (!RUN_ID_PATTERN.test(runId)) throw new StreamFailure('INVALID_RUN', 'Invalid run ID');
    const key = `${session.sessionId}:${runId}`;
    const request = { message, kind: options.kind ?? 'prompt', customInstructions: options.customInstructions, ...(options.fileRefs?.length ? { fileRefs: options.fileRefs } : {}) };
    const legacyRequestKey = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const requestKey = options.userAccount
      ? createHash('sha256').update(JSON.stringify({ ...request, userAccount: options.userAccount })).digest('hex')
      : legacyRequestKey;
    let job = this.jobs.get(key);
    if (!job) {
      const listeners = new Set<Send>();
      job = { requestKey, listeners, done: Promise.resolve() };
      this.jobs.set(key, job);
      job.done = this.execute(session, message, runId, requestKey, legacyRequestKey, deadlineAt, policy, options, (event, sequence) => {
        for (const listener of listeners) listener(event, sequence);
      }, run => { job!.run = run; })
        .finally(() => { this.jobs.delete(key); });
      void job.done.catch(error => eventLog.error('a2a:direct-run', `${key}: ${String(error)}`));
    } else if (job.requestKey !== requestKey && job.requestKey !== legacyRequestKey) {
      throw new StreamFailure('RUN_CONFLICT', 'Run ID was already used for a different message');
    }
    let sequence = after;
    const listener: Send = (event, index) => {
      if (index > sequence) { sequence = index; send(event, index); }
    };
    // Admission and replay both run before the first await in execute returns to a caller.
    job.run?.events.forEach((event, index) => listener(event, index));
    job.listeners.add(listener);
    let disconnect: (() => void) | undefined;
    try {
      if (!options.subscriberSignal) await job.done;
      else if (!options.subscriberSignal.aborted) {
        await Promise.race([
          job.done,
          new Promise<void>(resolve => {
            disconnect = resolve;
            options.subscriberSignal!.addEventListener('abort', disconnect, { once: true });
          }),
        ]);
      }
    } finally {
      if (disconnect) options.subscriberSignal?.removeEventListener('abort', disconnect);
      job.listeners.delete(listener);
    }
  }

  private async execute(
    session: SessionRecord,
    message: string,
    runId: string,
    requestKey: string,
    legacyRequestKey: string,
    deadlineAt: number,
    policy: ExecutionPolicy,
    options: { kind?: 'prompt' | 'compaction'; customInstructions?: string; fileRefs?: FileReference[]; userAccount?: string },
    send: Send,
    admitted: (run: DirectRun) => void,
  ): Promise<void> {
    let run: DirectRun;
    try {
      run = await this.store.readRun(session.sessionId, runId) as DirectRun;
      if (run.transport !== 'a2a' || run.userId !== session.userId || run.agentId !== session.agentId
          || (run.requestKey !== requestKey && !(run.userAccount === undefined && run.requestKey === legacyRequestKey))) {
        throw new StreamFailure('RUN_CONFLICT', 'Run ID was already used for another request');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      run = {
        transport: 'a2a', runId, operationId: runId, agentId: session.agentId, userId: session.userId,
        message, requestKey, deadlineAt, policy, status: 'running', startedAt: Date.now(), events: [], lastRemoteSequence: -1,
        kind: options.kind ?? 'prompt', customInstructions: options.customInstructions,
        ...(options.userAccount ? { userAccount: options.userAccount } : {}),
        ...(options.fileRefs?.length ? { fileRefs: options.fileRefs } : {}),
      };
      await this.store.recordRun(session.sessionId, runId, run);
    }
    admitted(run);
    run.events.forEach(send);
    if (run.status !== 'running') {
      await this.updateUsage(session);
      return;
    }
    const persist = () => {
      if (this.store.wasDeleted(session.sessionId) || !this.store.getByAgent(session.sessionId, session.agentId)) {
        throw new StreamFailure('SESSION_CLOSED', 'Session was deleted');
      }
      return this.store.recordRun(session.sessionId, runId, run);
    };
    const publish = async (event: Event) => {
      run.events.push({ ...event, sessionId: session.sessionId, agentId: session.agentId, runId });
      await persist();
      if (event.type === 'done') await this.updateUsage(session);
      send(run.events.at(-1)!, run.events.length - 1);
    };
    try {
      await ensureRemoteContext(this.store, session, policy.connectTimeoutMs);
      const binding = session.a2a!;
      const client = await new ClientFactory({
        transports: [new RestTransportFactory({
          fetchImpl: (input, init) => fetch(input, { ...init, redirect: 'error' }),
        })],
        preferredTransports: ['HTTP+JSON'],
      }).createFromAgentCard(pinnedCard(session.agentId, binding.interfaceUrl));
      const remaining = run.deadlineAt - Date.now();
      if (remaining <= 0) await this.cancel(session, runId, policy.cancelGraceMs);
      const signal = AbortSignal.timeout(Math.max(remaining, policy.connectTimeoutMs));
      const headers = {
        'X-A2A-Secret': A2A_SHARED_SECRET,
        'X-Agent-Bot-Grant': sessionGrant(binding, session.userId, 'send', session.storageUserId ?? session.userId, run.userAccount),
        'X-Forwarded-User': session.userId,
        'A2A-Extensions': SESSION_EXTENSION,
      };
      let terminal = false;
      for await (const item of client.sendMessageStream({
        tenant: '', metadata: {},
        message: {
          messageId: runId, contextId: binding.contextId, taskId: '', role: Role.ROLE_USER,
          parts: [{ content: { $case: 'text', value: message }, metadata: {}, filename: '', mediaType: 'text/plain' }],
          metadata: { ...(run.fileRefs?.length ? { [SHARED_FILES_EXTENSION]: { inputs: run.fileRefs } } : {}), [SESSION_EXTENSION]: {
            operationId: runId, deadlineAt: run.deadlineAt, executionPolicy: run.policy,
            kind: run.kind, customInstructions: run.customInstructions,
          } },
          extensions: [SESSION_EXTENSION], referenceTaskIds: [],
        },
        configuration: { acceptedOutputModes: ['text/plain'], returnImmediately: false, taskPushNotificationConfig: undefined },
      }, { signal, serviceParameters: headers })) {
        const payload = item.payload;
        if (payload?.$case === 'task') {
          run.taskId = payload.value.id;
          await persist();
        }
        if (payload?.$case === 'statusUpdate') {
          const extension = payload.value.metadata?.[SESSION_EXTENSION];
          const events = extension && typeof extension === 'object' && !Array.isArray(extension)
            ? (extension as Record<string, unknown>).events : undefined;
          if (Array.isArray(events)) {
            for (const raw of events) {
              if (!raw || typeof raw !== 'object') continue;
              const event = raw as Event;
              const sequence = event.eventSequence;
              if (typeof sequence !== 'number' || sequence <= run.lastRemoteSequence) continue;
              run.lastRemoteSequence = sequence;
              // Terminal events are delivered only after the A2A Task itself confirms its terminal state.
              if (event.type !== 'done' && event.type !== 'error') {
                await publish(event.type === 'session_start' ? { ...event, client: clientBudgets(run.policy) } : event);
              }
              else {
                run.remoteTerminal = event;
                await persist();
              }
            }
          }
          const state = payload.value.status?.state;
          if ([TaskState.TASK_STATE_COMPLETED, TaskState.TASK_STATE_FAILED, TaskState.TASK_STATE_CANCELED, TaskState.TASK_STATE_REJECTED].includes(state ?? 0)) {
            terminal = true;
            run.status = state === TaskState.TASK_STATE_COMPLETED ? 'done' : 'error';
            const reported = run.remoteTerminal;
            run.finishedAt = Date.now();
            if (run.status === 'error') {
              run.errorCode = state === TaskState.TASK_STATE_CANCELED ? 'CANCELLED' : 'REMOTE_ERROR';
              run.errorMessage = payload.value.status?.message?.parts.map(part => part.content?.$case === 'text' ? part.content.value : '').join('') || 'Remote A2A Task failed';
            }
            await publish(run.status === 'done'
              ? { ...reported, type: 'done' }
              : { type: 'error', code: reported?.code ?? run.errorCode, message: reported?.message ?? run.errorMessage });
          }
        }
        // A core-compliant peer may stream only Artifacts; the Session profile also carries progress events.
        if (payload?.$case === 'artifactUpdate' && run.lastRemoteSequence < 0) {
          for (const part of payload.value.artifact?.parts ?? []) {
            if (part.content?.$case === 'text') await publish({ type: 'text_delta', delta: part.content.value });
          }
        }
      }
      if (!terminal) throw new StreamFailure('STREAM_INCOMPLETE', 'A2A stream ended before Task completion');
    } catch (error) {
      const code = error instanceof StreamFailure ? error.code : 'A2A_TRANSPORT_FAILED';
      eventLog.error('a2a:direct', `${session.sessionId}/${runId}: ${String(error)}`);
      if (Date.now() >= run.deadlineAt) {
        await this.cancel(session, runId, policy.cancelGraceMs).catch(cancelError =>
          eventLog.error('a2a:cancel', `${session.sessionId}/${runId}: ${String(cancelError)}`));
      }
      // Transport failures are uncertain, not terminal; retrying this Run reattaches to the same remote operation.
      if (run.status === 'running') {
        send({ type: 'error', code, message: '遠端工作狀態尚未確認，請以相同 Run 續接，勿重送新工作。', runId, sessionId: session.sessionId, recoverable: true }, run.events.length);
      }
    }
  }

  private async updateUsage(session: SessionRecord): Promise<void> {
    const runs = await readSessionRuns(session);
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalCostUsd: 0 };
    const completed = runs.filter(run => run.status === 'done' && run.kind !== 'compaction');
    for (const run of completed) {
      const reported = run.remoteTerminal?.usage;
      if (!reported || typeof reported !== 'object') continue;
      for (const key of Object.keys(usage) as Array<keyof TokenUsage>) {
        const value = (reported as Event)[key];
        if (typeof value === 'number' && Number.isFinite(value)) usage[key] += value;
      }
    }
    await this.store.updateA2AUsage(session.sessionId, session.agentId, completed.length, usage);
  }

  async cancel(session: SessionRecord, runId: string, timeoutMs: number): Promise<{ stopped: boolean }> {
    const response = await sessionManagement(session, 'cancel', 'POST', '/cancel', { runId }, timeoutMs);
    const result = await response.json() as { stopped?: unknown };
    if (!response.ok) throw new StreamFailure('STOP_UNCONFIRMED', `A2A cancellation returned HTTP ${response.status}`);
    return { stopped: response.status === 200 && result.stopped === true };
  }
}

const clients = new WeakMap<SessionStore, DirectA2AClient>();
export function directA2AClient(store: SessionStore): DirectA2AClient {
  let client = clients.get(store);
  if (!client) { client = new DirectA2AClient(store); clients.set(store, client); }
  return client;
}

async function readSessionRuns(session: SessionRecord): Promise<DirectRun[]> {
  const directory = path.join(SESSION_ROOT, 'runs', session.sessionId);
  let files: string[];
  try { files = await fs.readdir(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const runs: DirectRun[] = [];
  for (const file of files.filter(file => file.endsWith('.json'))) {
    const run = JSON.parse(await fs.readFile(path.join(directory, file), 'utf8')) as DirectRun;
    if (run.transport === 'a2a' && run.agentId === session.agentId && run.userId === session.userId) runs.push(run);
  }
  runs.sort((a, b) => a.startedAt - b.startedAt || a.runId.localeCompare(b.runId));
  return runs;
}

export async function a2aTranscript(session: SessionRecord): Promise<Event[]> {
  const runs = await readSessionRuns(session);
  const history: Event[] = [];
  for (const run of runs.filter(run => run.kind !== 'compaction')) {
    const timestamp = new Date(run.startedAt).toISOString();
    const append = (entry: Event) => history.push({
      id: `${run.runId}-${history.length}`, sequence: history.length, timestamp, sessionId: session.sessionId, ...entry,
    });
    append({ role: 'user', content: run.message });
    let blocks: Event[] = [];
    const flush = (presentation: string) => {
      if (!blocks.length) return;
      append({ role: 'assistant', content: blocks.filter(block => block.type === 'text').map(block => block.text).join(''), blocks, presentation });
      blocks = [];
    };
    for (const event of run.events) {
      if (event.type === 'text_delta' || event.type === 'thinking_delta') {
        const type = event.type === 'text_delta' ? 'text' : 'thinking';
        const last = blocks.at(-1);
        const field = type === 'text' ? 'text' : 'thinking';
        if (last?.type === type) last[field] = String(last[field] ?? '') + String(event.delta ?? '');
        else blocks.push({ id: String(event.blockId ?? `${run.runId}-${history.length}-${blocks.length}`), type, [field]: String(event.delta ?? ''), contentIndex: blocks.length });
      }
      if (event.type === 'tool_start') {
        blocks.push({
          id: String(event.toolCallId), type: 'toolCall', toolCallId: event.toolCallId,
          toolName: event.toolName, arguments: event.args ?? {}, contentIndex: blocks.length,
        });
        flush('commentary');
      }
      if (event.type === 'tool_end') {
        const content = typeof event.result === 'string' ? event.result : JSON.stringify(event.result ?? '');
        const cards = Array.isArray(event.presentations) ? event.presentations.slice(0, 8) : [];
        append({
          role: 'toolResult', content, toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError,
          blocks: [
            { id: `${run.runId}-${history.length}-result`, type: 'text', text: content, contentIndex: 0 },
            ...cards.map((card, index) => ({
              id: `${run.runId}-${history.length}-card-${index}`, type: 'toolPresentation', card, contentIndex: index + 1,
            })),
          ],
        });
      }
    }
    flush('final');
  }
  return history;
}

export async function a2aSessionStats(session: SessionRecord): Promise<Event> {
  const runs = await readSessionRuns(session);
  const terminal = [...runs].reverse().find(run => run.remoteTerminal)?.remoteTerminal;
  const tokens = typeof terminal?.contextInputTokens === 'number' ? terminal.contextInputTokens : null;
  const window = typeof terminal?.contextWindow === 'number' ? terminal.contextWindow : 0;
  return {
    sessionId: session.sessionId,
    contextUsage: window > 0 ? { tokens, contextWindow: window, percent: tokens === null ? null : Math.min(100, 100 * tokens / window) } : null,
    contextBudget: terminal?.contextBudget ?? null,
    activeContextActivity: null,
    lastPromptActivity: terminal?.taskBudget ?? null,
  };
}
