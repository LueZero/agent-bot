import { randomUUID } from 'node:crypto';
import fetch from 'node-fetch';
import { A2A_SHARED_SECRET } from '../config.js';

/** Identifies this Orchestrator process, so a liveness probe that loops back to this node is never trusted. */
export const ORCHESTRATOR_INSTANCE_ID = randomUUID();

export type ParentLiveness = 'present' | 'absent' | 'unknown';

/**
 * Asks the Orchestrator that started a cross-host delegation whether the parent session still exists.
 * Only an explicit answer from another node counts; errors, timeouts and older nodes without the
 * endpoint are 'unknown', so the caller keeps the child.
 */
export async function askParentLiveness(
  origin: string, parentSessionId: string, userId: string, timeoutMs: number,
): Promise<ParentLiveness> {
  try {
    const response = await fetch(`${origin.replace(/\/+$/, '')}/a2a/sessions/${encodeURIComponent(parentSessionId)}/liveness`, {
      headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.text();
      return 'unknown';
    }
    const body = await response.json() as { instanceId?: unknown; exists?: unknown };
    if (typeof body.instanceId !== 'string' || body.instanceId === ORCHESTRATOR_INSTANCE_ID) return 'unknown';
    if (body.exists === true) return 'present';
    if (body.exists === false) return 'absent';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}
