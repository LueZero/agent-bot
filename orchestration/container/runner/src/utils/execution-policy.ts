import { createHash } from 'node:crypto';
import type { EventEmitter } from 'node:events';

// Cross-service contract tests cover this module and the Orchestrator's internal module.
export interface ExecutionPolicy {
  readonly schemaVersion: 1;
  readonly runTimeoutMs: number;
  readonly connectTimeoutMs: number;
  readonly modelRequestTimeoutMs: number;
  readonly modelIdleTimeoutMs: number;
  readonly compactionTimeoutMs: number;
  readonly cancelGraceMs: number;
  readonly delegationTimeoutMs: number;
  readonly modelMaxRetries: number;
  readonly retryBaseDelayMs: number;
}

export interface PolicySnapshot {
  policy: ExecutionPolicy;
  revision: string;
  source: 'central' | 'verified-cache';
  verifiedAt: number;
  localRevision?: string;
  incomingRevision?: string;
}

export const POLICY_DISCOVERY_TIMEOUT_MS = 5000;
export const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
export const MAX_POLICY_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const fields = [
  'runTimeoutMs', 'connectTimeoutMs', 'modelRequestTimeoutMs', 'modelIdleTimeoutMs',
  'compactionTimeoutMs', 'cancelGraceMs', 'delegationTimeoutMs', 'modelMaxRetries', 'retryBaseDelayMs',
] as const;
const fieldNames = new Set<string>(fields);

export class ExecutionFailure extends Error {
  constructor(readonly code: string, message: string, readonly phase?: string) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

export function parsePolicy(value: unknown): ExecutionPolicy {
  if (!isRecord(value) || value.schemaVersion !== 1) {
    throw new ExecutionFailure('POLICY_INVALID', 'Execution policy schemaVersion must be 1', 'configuration');
  }
  if (Object.keys(value).some(key => key !== 'schemaVersion' && !fieldNames.has(key))) {
    throw new ExecutionFailure('POLICY_INVALID', 'Unknown execution policy field', 'configuration');
  }
  const readNumber = (field: typeof fields[number]): number => {
    const number = value[field];
    const minimum = field === 'modelMaxRetries' ? 0 : 1;
    const maximum = field === 'modelMaxRetries' ? 10 : MAX_POLICY_TIMEOUT_MS;
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
      throw new ExecutionFailure('POLICY_INVALID', `${field} must be an integer in ${minimum}..${maximum}`, 'configuration');
    }
    return number;
  };
  const policy: ExecutionPolicy = {
    schemaVersion: 1,
    runTimeoutMs: readNumber('runTimeoutMs'),
    connectTimeoutMs: readNumber('connectTimeoutMs'),
    modelRequestTimeoutMs: readNumber('modelRequestTimeoutMs'),
    modelIdleTimeoutMs: readNumber('modelIdleTimeoutMs'),
    compactionTimeoutMs: readNumber('compactionTimeoutMs'),
    cancelGraceMs: readNumber('cancelGraceMs'),
    delegationTimeoutMs: readNumber('delegationTimeoutMs'),
    modelMaxRetries: readNumber('modelMaxRetries'),
    retryBaseDelayMs: readNumber('retryBaseDelayMs'),
  };
  if (policy.retryBaseDelayMs * 2 ** Math.max(0, policy.modelMaxRetries - 1) > 2147483647) {
    throw new ExecutionFailure('POLICY_INVALID', 'Model retry delay would overflow the runtime timer', 'configuration');
  }
  return Object.freeze(policy);
}

export function policyRevision(policy: ExecutionPolicy): string {
  return createHash('sha256').update(JSON.stringify(parsePolicy(policy))).digest('hex').slice(0, 16);
}

export function restrictPolicy(local: ExecutionPolicy, incoming?: unknown): ExecutionPolicy {
  const base = parsePolicy(local);
  if (incoming === undefined) return base;
  const requested = parsePolicy(incoming);
  const result: Record<string, number> = { schemaVersion: 1 };
  for (const field of fields) {
    result[field] = field === 'retryBaseDelayMs'
      ? Math.max(base[field], requested[field])
      : Math.min(base[field], requested[field]);
  }
  return parsePolicy(result);
}

export function runDeadline(policy: ExecutionPolicy, requested?: number, kind: 'prompt' | 'compaction' = 'prompt', now = Date.now()): number {
  if (requested !== undefined && (!Number.isSafeInteger(requested) || requested <= now)) {
    throw new ExecutionFailure('TIMEOUT', 'Execution deadline is invalid or already expired', 'admission');
  }
  const budget = kind === 'compaction' ? Math.min(policy.runTimeoutMs, policy.compactionTimeoutMs) : policy.runTimeoutMs;
  return Math.min(now + budget, requested ?? Infinity);
}

export function abortTimeoutMs(policy: ExecutionPolicy, hops = 1): number {
  return policy.cancelGraceMs + 1000 * hops;
}

export function clientBudgets(policy: ExecutionPolicy): { controlTimeoutMs: number; abortTimeoutMs: number } {
  return { controlTimeoutMs: policy.connectTimeoutMs + 3000, abortTimeoutMs: abortTimeoutMs(policy, 3) };
}

export function heartbeatMs(policy: ExecutionPolicy): number {
  return Math.max(1, Math.min(15000, Math.floor(policy.connectTimeoutMs / 3)));
}

/** Headers and total lifetime have different owners; disposing one must not cancel the other. */
export function timeoutSignal(timeoutMs: number, parent?: AbortSignal, code = 'CONNECT_TIMEOUT'): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new ExecutionFailure(code, code, code === 'TIMEOUT' ? 'execution' : 'transport')), Math.max(1, timeoutMs));
  return {
    signal: parent ? AbortSignal.any([parent, controller.signal]) : controller.signal,
    dispose: () => clearTimeout(timer),
  };
}

export function requestLifecycle(response: Pick<EventEmitter, 'on' | 'off'> & { writableEnded: boolean; destroyed: boolean }, deadlineAt: number): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const close = () => {
    if (!response.writableEnded) controller.abort(new ExecutionFailure('CANCELLED', 'CLIENT_DISCONNECTED', 'transport'));
  };
  const expire = () => controller.abort(new ExecutionFailure('TIMEOUT', 'Execution deadline exceeded', 'execution'));
  response.on('close', close);
  if (response.destroyed) close();
  if (deadlineAt <= Date.now()) expire();
  const timer = setTimeout(expire, Math.max(1, deadlineAt - Date.now()));
  return {
    signal: controller.signal,
    dispose() { clearTimeout(timer); response.off('close', close); },
  };
}

export async function waitForStop(stopping: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      stopping.then(() => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN']);
const INTERRUPTED_CODES = new Set(['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);

/** Maps transport errno values to product codes so callers never see raw socket errors. */
export function failureCode(error: unknown, signal?: AbortSignal): string {
  const reason: unknown = signal?.aborted ? signal.reason : error;
  const errno = isRecord(reason) && isRecord(reason.cause) && typeof reason.cause.code === 'string' ? reason.cause.code : undefined;
  if (errno && UNREACHABLE_CODES.has(errno)) return 'TARGET_UNAVAILABLE';
  if (errno && INTERRUPTED_CODES.has(errno)) return 'STREAM_INCOMPLETE';
  if (isRecord(reason) && typeof reason.code === 'string') {
    if (UNREACHABLE_CODES.has(reason.code)) return 'TARGET_UNAVAILABLE';
    if (INTERRUPTED_CODES.has(reason.code)) return 'STREAM_INCOMPLETE';
    return reason.code;
  }
  if (signal?.aborted) return isRecord(reason) && reason.message === 'TIMEOUT' ? 'TIMEOUT' : 'CANCELLED';
  return 'TRANSPORT_ERROR';
}

const FAILURE_MESSAGES: Record<string, string> = {
  TIMEOUT: 'Execution deadline exceeded; downstream work was asked to stop',
  CANCELLED: 'Execution was cancelled',
  STREAM_INCOMPLETE: 'Stream ended before the work finished; check run state before continuing',
  TARGET_UNAVAILABLE: 'Target agent service is unreachable',
};

/** Stable, non-leaking message for transport failures; other errors keep their own message. */
export function failureMessage(code: string, error: unknown): string {
  return FAILURE_MESSAGES[code] ?? (error instanceof Error ? error.message : String(error));
}
