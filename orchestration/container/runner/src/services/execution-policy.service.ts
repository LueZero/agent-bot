import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  parsePolicy, policyRevision, restrictPolicy, timeoutSignal,
  POLICY_DISCOVERY_TIMEOUT_MS, ExecutionFailure, type PolicySnapshot,
} from '../utils/execution-policy.js';
import { A2A_SHARED_SECRET, ORCHESTRATOR_URL, SESSIONS_DIR } from '../config.js';
import { agentLog } from '../logger.js';

const cacheFile = path.join(SESSIONS_DIR, 'runtime-policy.json');
let persistence = Promise.resolve();

async function readCache(): Promise<PolicySnapshot | undefined> {
  try {
    const value = JSON.parse(await fs.readFile(cacheFile, 'utf8')) as PolicySnapshot;
    const policy = parsePolicy(value.policy);
    if (value.revision !== policyRevision(policy) || !Number.isSafeInteger(value.verifiedAt) || value.verifiedAt <= 0) {
      throw new Error('Policy cache integrity check failed');
    }
    return { ...value, policy, source: 'verified-cache' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new ExecutionFailure('POLICY_CACHE_INVALID', `Cannot read verified policy cache: ${String(error)}`, 'configuration');
  }
}

export async function resolveExecutionPolicy(incoming?: unknown, signal?: AbortSignal): Promise<PolicySnapshot> {
  const requested = incoming === undefined ? undefined : parsePolicy(incoming);
  try {
    if (!['http:', 'https:'].includes(new URL(ORCHESTRATOR_URL).protocol)) throw new Error('HTTP(S) required');
  } catch (error) {
    throw new ExecutionFailure('POLICY_INVALID', `Invalid Orchestrator policy URL: ${String(error)}`, 'configuration');
  }
  const lifetime = timeoutSignal(POLICY_DISCOVERY_TIMEOUT_MS, signal);
  let snapshot: PolicySnapshot;
  try {
    const response = await fetch(`${ORCHESTRATOR_URL}/a2a/runtime-policy`, {
      headers: { 'X-A2A-Secret': A2A_SHARED_SECRET }, signal: lifetime.signal, redirect: 'error',
    });
    if (response.status >= 400 && response.status < 500) {
      throw new ExecutionFailure('POLICY_REJECTED', `Policy service rejected request: HTTP ${response.status}`, 'configuration');
    }
    const text = await response.text();
    let value: PolicySnapshot & { code?: string };
    try { value = JSON.parse(text) as PolicySnapshot & { code?: string }; }
    catch {
      if (response.ok) throw new ExecutionFailure('POLICY_INVALID', 'Policy service returned invalid JSON', 'configuration');
      throw new Error(`Policy service unavailable: HTTP ${response.status}`);
    }
    if (!value || typeof value !== 'object') throw new ExecutionFailure('POLICY_INVALID', 'Invalid policy response', 'configuration');
    if (!response.ok) {
      if (response.status === 401 || response.status === 403 || value.code === 'POLICY_INVALID') {
        throw new ExecutionFailure('POLICY_REJECTED', `Policy service rejected configuration: HTTP ${response.status}`, 'configuration');
      }
      throw new Error(`Policy service unavailable: HTTP ${response.status}`);
    }
    const policy = parsePolicy(value.policy);
    if (value.revision !== policyRevision(policy)) throw new ExecutionFailure('POLICY_INVALID', 'Policy revision mismatch', 'configuration');
    snapshot = { policy, revision: value.revision, verifiedAt: Date.now(), source: 'central' };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ExecutionFailure && ['POLICY_INVALID', 'POLICY_REJECTED'].includes(error.code)) throw error;
    const cached = await readCache();
    if (!cached) throw new ExecutionFailure('POLICY_UNAVAILABLE', 'No verified execution policy is available; new work is not admitted', 'configuration');
    snapshot = cached;
    agentLog('WARN', '-', `policy:verified_cache revision=${cached.revision} verifiedAt=${cached.verifiedAt} reason=${String(error)}`);
  } finally {
    lifetime.dispose();
  }
  if (snapshot.source === 'central') {
    const next = persistence.then(async () => {
      await fs.mkdir(SESSIONS_DIR, { recursive: true });
      const temporary = `${cacheFile}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, JSON.stringify(snapshot), 'utf8');
        await fs.rename(temporary, cacheFile);
      } finally {
        await fs.rm(temporary, { force: true });
      }
    });
    persistence = next.catch(error => agentLog('ERROR', '-', `policy:persist_failed ${error}`));
    await next;
  }
  const policy = restrictPolicy(snapshot.policy, requested);
  return {
    ...snapshot, policy, revision: policyRevision(policy), localRevision: snapshot.revision,
    incomingRevision: requested ? policyRevision(requested) : undefined,
  };
}
