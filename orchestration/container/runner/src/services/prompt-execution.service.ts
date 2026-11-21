import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SESSIONS_DIR } from '../config.js';
import { isValidSessionId } from '../utils/session-id.js';
import { requestLifecycle, runDeadline, RUN_ID_PATTERN, clientBudgets, type ExecutionPolicy } from '../utils/execution-policy.js';
import type { Response } from 'express';
import { resolveExecutionPolicy } from './execution-policy.service.js';
import { agentLog } from '../logger.js';

export { RUN_ID_PATTERN };
export interface ExecutionRecord {
  runId: string;
  sessionId: string;
  parentRunId?: string;
  traceId?: string;
  deadlineAt: number;
  startedAt: number;
  finishedAt?: number;
  status: 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted';
  errorCode?: string;
  errorPhase?: string;
  kind: 'prompt' | 'compaction';
  policy: ExecutionPolicy;
  policyRevision: string;
  policySource: 'central' | 'verified-cache';
  policyVerifiedAt: number;
  localPolicyRevision?: string;
  incomingPolicyRevision?: string;
  abortRequestedAt?: number;
}

const active = new Map<string, PromptExecution>();
function recordPath(sessionId: string, runId: string): string {
  if (!isValidSessionId(sessionId) || !RUN_ID_PATTERN.test(runId)) throw new Error('Invalid run identity');
  return path.join(SESSIONS_DIR, sessionId, 'runs', `${runId}.json`);
}

export class PromptExecution {
  readonly done: Promise<void>;
  private resolveDone!: () => void;
  abortReason?: string;
  phase = 'execution';
  private idleTimer?: NodeJS.Timeout;
  private compactionTimer?: NodeJS.Timeout;
  private stopTimer?: NodeJS.Timeout;
  private response?: Response;
  private persistence = Promise.resolve();
  private disposeLifetime?: () => void;
  private abort?: (reason: string) => Promise<void>;
  constructor(readonly record: ExecutionRecord) {
    this.done = new Promise(resolve => { this.resolveDone = resolve; });
  }
  attach(response: Response, abort: (reason: string) => Promise<void>): AbortSignal {
    this.abort = abort;
    this.response = response;
    const lifetime = requestLifecycle(response, this.record.deadlineAt);
    const cancel = () => this.requestAbort(lifetime.signal.reason?.code ?? 'CANCELLED');
    lifetime.signal.addEventListener('abort', cancel, { once: true });
    if (lifetime.signal.aborted) cancel();
    this.disposeLifetime = () => { lifetime.dispose(); lifetime.signal.removeEventListener('abort', cancel); };
    return lifetime.signal;
  }
  private requestAbort(reason: string): void {
    this.markCancellation(reason);
    this.abort?.(reason).catch(error => agentLog('ERROR', this.record.sessionId, `prompt:abort_failed ${error}`));
  }
  markCancellation(reason: string): void {
    if (this.record.abortRequestedAt) return;
    this.abortReason ??= reason;
    this.record.abortRequestedAt = Date.now();
    this.record.status = 'cancelling';
    this.record.errorCode = this.abortCode;
    this.record.errorPhase ??= this.phase;
    this.persist().catch(error => agentLog('ERROR', this.record.sessionId, `prompt:cancel_record_failed ${error}`));
    this.stopTimer = setTimeout(() => {
      const response = this.response;
      if (!response || response.destroyed || response.writableEnded) return;
      const error = {
        type: 'error', code: 'STOP_UNCONFIRMED', causeCode: this.abortCode, phase: this.record.errorPhase,
        message: 'Cancellation requested but the Run has not stopped; Session remains locked',
        runId: this.record.runId, sessionId: this.record.sessionId, stopConfirmed: false,
      };
      agentLog('ERROR', this.record.sessionId, `prompt:stop_unconfirmed runId=${this.record.runId}`);
      if (response.headersSent) response.end(`data: ${JSON.stringify(error)}\n\n`);
      else response.status(504).json({ ...error, error: error.message });
    }, this.record.policy.cancelGraceMs);
  }
  startEvent(): Record<string, unknown> {
    const r = this.record;
    return {
      type: 'session_start', sessionId: r.sessionId, runId: r.runId, deadlineAt: r.deadlineAt,
      policy: r.policy, policyRevision: r.policyRevision, policySource: r.policySource,
      policyVerifiedAt: r.policyVerifiedAt, localPolicyRevision: r.localPolicyRevision,
      incomingPolicyRevision: r.incomingPolicyRevision, client: clientBudgets(r.policy),
    };
  }
  private persist(): Promise<void> {
    const filename = recordPath(this.record.sessionId, this.record.runId);
    const content = JSON.stringify(this.record);
    const write = this.persistence.then(async () => {
      const temporary = `${filename}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, content, 'utf8');
        await fs.rename(temporary, filename);
      } finally {
        await fs.rm(temporary, { force: true });
      }
    });
    this.persistence = write.catch(error => agentLog('ERROR', this.record.sessionId, `prompt:persist_failed ${error}`));
    return write;
  }
  modelRequest(): void {
    if (this.phase === 'compaction') return;
    this.phase = 'model';
    this.armIdleTimer();
  }
  private armIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.requestAbort('MODEL_IDLE_TIMEOUT'), this.record.policy.modelIdleTimeoutMs);
  }
  observe(event: { type: string; errorMessage?: unknown; aborted?: unknown }): void {
    if (event.type === 'message_update' && this.phase === 'model') this.armIdleTimer();
    if (event.type === 'message_end' || event.type === 'tool_execution_start' || event.type === 'compaction_start') {
      if (this.idleTimer) clearTimeout(this.idleTimer);
    }
    if (event.type === 'tool_execution_start') this.phase = 'tool';
    if (event.type === 'compaction_start') {
      this.phase = 'compaction';
      if (this.compactionTimer) clearTimeout(this.compactionTimer);
      this.compactionTimer = setTimeout(() => this.requestAbort('COMPACTION_TIMEOUT'), this.record.policy.compactionTimeoutMs);
    }
    if (event.type === 'compaction_end') {
      if (this.compactionTimer) clearTimeout(this.compactionTimer);
      if (event.errorMessage || event.aborted) this.record.errorPhase ??= 'compaction';
      this.phase = 'execution';
    }
  }
  get abortCode(): string | undefined {
    return this.abortReason ? this.abortReason.toUpperCase().includes('TIMEOUT') ? this.abortReason : 'CANCELLED' : undefined;
  }
  async finish(errorCode?: string): Promise<void> {
    const { record } = this;
    this.disposeLifetime?.();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.compactionTimer) clearTimeout(this.compactionTimer);
    if (this.stopTimer) clearTimeout(this.stopTimer);
    record.status = this.abortReason
      ? this.abortReason.toUpperCase().includes('TIMEOUT') ? 'timed_out' : 'cancelled'
      : errorCode ? 'failed' : 'succeeded';
    record.errorCode = this.abortCode ?? errorCode;
    if (record.errorCode) record.errorPhase ??= this.phase;
    record.finishedAt = Date.now();
    try {
      await this.persist();
    } finally {
      if (active.get(record.sessionId) === this) active.delete(record.sessionId);
      this.resolveDone();
    }
  }
}

export function getPromptExecution(sessionId: string): PromptExecution | undefined {
  return active.get(sessionId);
}

export async function startPromptExecution(
  sessionId: string,
  input: { runId?: unknown; parentRunId?: unknown; traceId?: unknown; deadlineAt?: unknown; executionPolicy?: unknown; kind?: 'prompt' | 'compaction' },
  signal?: AbortSignal,
): Promise<PromptExecution> {
  const runId = input.runId ?? randomUUID();
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) throw new Error('Invalid runId');
  if (input.deadlineAt !== undefined
    && (typeof input.deadlineAt !== 'number' || !Number.isFinite(input.deadlineAt) || input.deadlineAt <= Date.now())) {
    throw new Error('Invalid or expired deadlineAt');
  }
  const startedAt = Date.now();
  const snapshot = await resolveExecutionPolicy(input.executionPolicy, signal);
  signal?.throwIfAborted();
  const execution = new PromptExecution({
    runId, sessionId,
    parentRunId: typeof input.parentRunId === 'string' ? input.parentRunId : undefined,
    traceId: typeof input.traceId === 'string' ? input.traceId : undefined,
    deadlineAt: runDeadline(snapshot.policy, typeof input.deadlineAt === 'number' ? input.deadlineAt : undefined, input.kind, startedAt),
    startedAt,
    status: 'running',
    kind: input.kind ?? 'prompt',
    policy: snapshot.policy, policyRevision: snapshot.revision,
    policySource: snapshot.source, policyVerifiedAt: snapshot.verifiedAt,
    localPolicyRevision: snapshot.localRevision, incomingPolicyRevision: snapshot.incomingRevision,
  });
  const target = recordPath(sessionId, runId);
  await fs.mkdir(path.dirname(target), { recursive: true });
  // A repeated run ID must never replay a possibly completed mutation.
  await fs.writeFile(target, JSON.stringify(execution.record), { encoding: 'utf8', flag: 'wx' });
  active.set(sessionId, execution);
  return execution;
}

export async function readPromptExecution(sessionId: string, runId: string): Promise<ExecutionRecord> {
  const current = active.get(sessionId);
  if (current?.record.runId === runId) return current.record;
  const record = JSON.parse(await fs.readFile(recordPath(sessionId, runId), 'utf8')) as ExecutionRecord;
  if (record.status === 'running' || record.status === 'cancelling') {
    return { ...record, status: 'interrupted', errorCode: 'RUNNER_RESTARTED' };
  }
  return record;
}
