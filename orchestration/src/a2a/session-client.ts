import { createHash, createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Role, TaskState } from '@a2a-js/sdk';
import { a2aAddress, fetchAgentCard, pinnedCard } from './card.js';
import { ClientFactory, RestTransportFactory } from '@a2a-js/sdk/client';
import { A2A_SHARED_SECRET, ORCHESTRATOR_BASE_URL, SESSION_ROOT, STORAGE_DOMAIN_ID } from '../config.js';
import { SHARED_FILES_EXTENSION, type FileReference } from '../files/shared-storage.js';
import type { FileService } from '../files/file-service.js';
import { artifactCard } from '../orchestrator/delegation-artifacts.js';
import { issueDelegationCapability } from '../orchestrator/delegation-capability.js';
import { sendStandardMessage, validateStandardCard } from './standard-message.js';
import type { AgentDefinition, SessionA2ABinding, SessionRecord, TokenUsage } from '../types.js';
import { isSessionClosed, type SessionStore } from '../session/session-store.js';
import type { ExecutionPolicy } from '../utils/execution-policy.js';
import { StreamFailure } from '../utils/sse.js';
import { RUN_ID_PATTERN } from '../utils/request-lifecycle.js';
import { eventLog } from '../logger.js';
import { abortTimeoutMs, clientBudgets } from '../utils/execution-policy.js';

export const SESSION_EXTENSION = 'urn:agent-bot:session:v1';
type Event = Record<string, unknown>;
type Send = (event: Event, sequence: number) => void;

interface DirectRun extends Event {
  standardContext?: { contextId?: string; inputTaskId?: string };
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

interface DirectSendOptions {
  files?: FileService;
  kind?: 'prompt' | 'compaction';
  customInstructions?: string;
  subscriberSignal?: AbortSignal;
  fileRefs?: FileReference[];
  userAccount?: string;
  authorizeToolInputs?: (refs: FileReference[]) => FileReference[];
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

export async function resolveSessionBinding(agent: AgentDefinition, contextId: string, signal: AbortSignal): Promise<NonNullable<SessionRecord['a2a']>> {
  if (!agent.a2a?.cardUrl) throw new StreamFailure('TARGET_INCOMPATIBLE', 'Agent has no a2a.cardUrl');
  const anonymous = agent.a2a.auth === 'none';
  const target = await fetchAgentCard(agent.a2a.cardUrl, signal, anonymous ? {} : undefined);
  if (!anonymous && target.card.capabilities?.extensions.some(extension => extension.uri === SESSION_EXTENSION)) {
    return { ...sessionBindingFromCard(target, contextId), ...(agent.delegation?.enabled ? { delegationEnabled: true } : {}) };
  }
  validateStandardCard(target.card, anonymous);
  return { profile: 'standard', cardUrl: target.cardUrl, interfaceUrl: target.interfaceUrl, anonymous };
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
  if (security?.$case !== 'apiKeySecurityScheme' || security.value.name.toLowerCase() !== 'x-a2a-secret' || security.value.location !== 'header'
    || (card.securityRequirements.length && !card.securityRequirements.some(option => Object.keys(option.schemes).every(key => key === 'runnerService')))) {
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
  if (binding?.profile !== 'agent-bot-session-v1') throw new StreamFailure('CONTROL_UNSUPPORTED', 'Agent has no managed Session interface');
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
  private readonly standardRuns = new Map<string, { runId: string; controller: AbortController }>();

  constructor(private readonly store: SessionStore) {}

  detachStandardSession(sessionId: string): void {
    this.standardRuns.get(sessionId)?.controller.abort(new StreamFailure('SESSION_CLOSED', 'Session was deleted'));
  }

  async send(
    session: SessionRecord,
    message: string,
    runId: string,
    deadlineAt: number,
    policy: ExecutionPolicy,
    send: Send,
    after = -1,
    options: DirectSendOptions = {},
  ): Promise<void> {
    if (!RUN_ID_PATTERN.test(runId)) throw new StreamFailure('INVALID_RUN', 'Invalid run ID');
    if (session.a2a?.profile === 'standard' && options.kind === 'compaction') throw new StreamFailure('CONTROL_UNSUPPORTED', 'Standard A2A has no compaction operation');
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
        .finally(() => {
          this.jobs.delete(key);
          if (this.standardRuns.get(session.sessionId)?.runId === runId) this.standardRuns.delete(session.sessionId);
        });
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
    options: DirectSendOptions,
    send: Send,
    admitted: (run: DirectRun) => void,
  ): Promise<void> {
    const binding = session.a2a;
    if (!binding || isSessionClosed(session)) throw new StreamFailure('SESSION_CLOSED', 'Session has no active A2A binding');
    let run: DirectRun;
    let fresh = false;
    try {
      run = await this.store.readRun(session.sessionId, runId) as DirectRun;
      if (run.transport !== 'a2a' || run.userId !== session.userId || run.agentId !== session.agentId
          || (run.requestKey !== requestKey && !(run.userAccount === undefined && run.requestKey === legacyRequestKey))) {
        throw new StreamFailure('RUN_CONFLICT', 'Run ID was already used for another request');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (binding.profile === 'standard') {
        // Different Run IDs cannot race to advance the same peer-assigned context.
        if (this.standardRuns.has(session.sessionId)) throw new StreamFailure('SESSION_BUSY', 'Another turn is active in this Session');
        this.standardRuns.set(session.sessionId, { runId, controller: new AbortController() });
        if ((await this.store.pendingSessionRuns(session.sessionId, session.agentId)).length) {
          throw new StreamFailure('SESSION_BUSY', 'A previous turn has not been reconciled');
        }
      }
      const refs = options.fileRefs ?? [];
      const inputs = binding.profile !== 'standard' && refs.length && options.authorizeToolInputs ? options.authorizeToolInputs(refs) : refs;
      run = {
        transport: 'a2a', runId, operationId: binding.profile === 'standard' ? randomUUID() : runId, agentId: session.agentId, userId: session.userId,
        message, requestKey, deadlineAt, policy, status: 'running', startedAt: Date.now(), events: [], lastRemoteSequence: -1,
        kind: options.kind ?? 'prompt', customInstructions: options.customInstructions,
        ...(options.userAccount ? { userAccount: options.userAccount } : {}),
        ...(inputs.length ? { fileRefs: inputs } : {}),
      };
      await this.store.recordRun(session.sessionId, runId, run);
      fresh = true;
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
    const publish = async (...events: Event[]) => {
      const first = run.events.length;
      for (const event of events) run.events.push({ ...event, sessionId: session.sessionId, agentId: session.agentId, runId });
      await persist();
      if (events.some(event => event.type === 'done')) await this.updateUsage(session);
      for (let i = first; i < run.events.length; i++) send(run.events[i], i);
    };
    if (binding.profile === 'standard') {
      try {
        // A persisted running operation without its live job is ambiguous. A2A does not promise deduplication.
        if (!fresh) throw new StreamFailure('INTERRUPTED', 'The previous turn has no confirmed result and was not sent again');
        if (run.deadlineAt <= Date.now()) throw new StreamFailure('TIMEOUT', 'The A2A turn deadline has expired');
        const signal = AbortSignal.any([AbortSignal.timeout(run.deadlineAt - Date.now()), this.standardRuns.get(session.sessionId)!.controller.signal]);
        const headers: Record<string, string> = binding.anonymous ? {} : { 'X-A2A-Secret': A2A_SHARED_SECRET };
        const target = await fetchAgentCard(binding.cardUrl, AbortSignal.any([signal, AbortSignal.timeout(policy.connectTimeoutMs)]), headers);
        if (target.interfaceUrl !== binding.interfaceUrl ||
            (!binding.anonymous && target.card.capabilities?.extensions.some(extension => extension.uri === SESSION_EXTENSION))) {
          throw new StreamFailure('TARGET_INCOMPATIBLE', 'The pinned Agent interface or Session profile changed');
        }
        validateStandardCard(target.card, binding.anonymous);
        const previous = (await readSessionRuns(session)).filter(record => record.runId !== runId).reverse();
        const contextId = previous.find(record => record.status === 'done' && record.standardContext)?.standardContext?.contextId;
        // A failed/interrupted turn may already have consumed the peer's input request.
        const taskId = previous[0]?.status === 'done' ? previous[0].standardContext?.inputTaskId : undefined;
        await publish({ type: 'session_start', policy: run.policy, client: clientBudgets(run.policy), kind: 'prompt', deadlineAt: run.deadlineAt });
        const result = await sendStandardMessage(target, {
          messageId: run.operationId, contextId, taskId, prompt: run.message,
          fileRefs: run.fileRefs, files: options.files, owner: session.storageUserId ?? session.userId, deadlineAt: run.deadlineAt,
          signal, headers: binding.anonymous ? {} : { ...headers, 'X-Forwarded-User': session.userId },
          anonymous: binding.anonymous, cancelTimeoutMs: abortTimeoutMs(policy), direct: true,
        });
        const text = [result.text, ...result.artifacts.map(artifactCard)].filter(Boolean).join('\n\n');
        run.standardContext = { contextId: result.contextId, inputTaskId: result.inputTaskId };
        run.status = 'done';
        run.finishedAt = Date.now();
        await publish(...(text ? [{ type: 'text_delta', delta: text }] : []), { type: 'done' });
      } catch (error) {
        if (run.status !== 'running' || this.store.wasDeleted(session.sessionId)) throw error;
        run.errorCode = error instanceof StreamFailure ? error.code : Date.now() >= run.deadlineAt ? 'TIMEOUT' : 'A2A_TRANSPORT_FAILED';
        run.errorMessage = error instanceof StreamFailure ? error.message : 'The A2A turn has no confirmed result; it was not retried';
        eventLog.error('a2a:direct', `${session.sessionId}/${runId}: ${String(error)}`);
        run.status = 'error';
        run.finishedAt = Date.now();
        await publish({ type: 'error', code: run.errorCode, message: run.errorMessage });
      }
      return;
    }
    try {
      await ensureRemoteContext(this.store, session, policy.connectTimeoutMs);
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
        ...(binding.delegationEnabled && run.kind === 'prompt' && remaining > 0 ? {
          'X-Delegation-Capability': issueDelegationCapability({ sessionId: session.sessionId, agentId: session.agentId,
            userId: session.userId, userAccount: run.userAccount, runId, deadlineAt: run.deadlineAt }),
        } : {}),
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
            const visible: Event[] = [];
            let receivedTerminal = false;
            for (const raw of events) {
              if (!raw || typeof raw !== 'object') continue;
              const event = raw as Event;
              const sequence = event.eventSequence;
              if (typeof sequence !== 'number' || sequence <= run.lastRemoteSequence) continue;
              run.lastRemoteSequence = sequence;
              // Terminal events are delivered only after the A2A Task itself confirms its terminal state.
              if (event.type !== 'done' && event.type !== 'error') {
                visible.push(event.type === 'session_start' ? { ...event, client: clientBudgets(run.policy) } : event);
              }
              else {
                run.remoteTerminal = event;
                receivedTerminal = true;
              }
            }
            if (visible.length) await publish(...visible);
            else if (receivedTerminal) await persist();
          }
          const state = payload.value.status?.state;
          if ([TaskState.TASK_STATE_COMPLETED, TaskState.TASK_STATE_FAILED, TaskState.TASK_STATE_CANCELED, TaskState.TASK_STATE_REJECTED].includes(state ?? 0)) {
            terminal = true;
            run.status = state === TaskState.TASK_STATE_COMPLETED ? 'done' : 'error';
            const reported = run.remoteTerminal;
            run.finishedAt = Date.now();
            if (run.status === 'error') {
              const errorEvent = reported?.type === 'error' ? reported : undefined;
              run.errorCode = state === TaskState.TASK_STATE_CANCELED ? 'CANCELLED'
                : typeof errorEvent?.code === 'string' ? errorEvent.code : 'REMOTE_ERROR';
              run.errorMessage = typeof errorEvent?.message === 'string' ? errorEvent.message
                : payload.value.status?.message?.parts.map(part => part.content?.$case === 'text' ? part.content.value : '').join('') || 'Remote A2A Task failed';
            }
            await publish(run.status === 'done'
              ? { ...reported, type: 'done' }
              : { type: 'error', code: run.errorCode, message: run.errorMessage });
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
        const result = event.result;
        const content = typeof result === 'string' ? result
          : Array.isArray(result) && result.length > 0 && result.every(block => block?.type === 'text' && typeof block.text === 'string')
            ? result.map(block => block.text).join('\n')
            : JSON.stringify(result ?? '');
        const cards = Array.isArray(event.presentations) ? event.presentations.slice(0, 8) : [];
        const files = Array.isArray(event.fileArtifacts) ? event.fileArtifacts : [];
        append({
          role: 'toolResult', content, toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError,
          blocks: [
            { id: `${run.runId}-${history.length}-result`, type: 'text', text: content, contentIndex: 0 },
            ...cards.map((card, index) => ({
              id: `${run.runId}-${history.length}-card-${index}`, type: 'toolPresentation', card, contentIndex: index + 1,
            })),
            ...files.map((card, index) => ({
              id: `${run.runId}-${history.length}-file-${index}`, type: 'fileArtifact', card, contentIndex: cards.length + index + 1,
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
