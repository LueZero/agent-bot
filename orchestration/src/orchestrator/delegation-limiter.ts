export const DEFAULT_MAX_PARALLEL_DELEGATIONS = 2;
export const MAX_PARALLEL_DELEGATIONS_CAP = 8;

export function normalizeMaxParallel(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_PARALLEL_DELEGATIONS;
  return Math.min(MAX_PARALLEL_DELEGATIONS_CAP, Math.max(1, Math.floor(value)));
}

export type DelegationSlot =
  | { ok: true; release: () => void }
  | { ok: false; status: 409 | 429; code: 'DELEGATION_IN_PROGRESS' | 'DELEGATION_LIMIT'; message: string };

/**
 * Process-local admission control for A2A calls.
 *
 * A child Session can run only one delegated prompt at a time, and a direct
 * source Session can hold at most `maxParallel` in-flight delegations.
 */
export class DelegationLimiter {
  private readonly activeBySource = new Map<string, number>();
  private readonly activeChildren = new Set<string>();

  acquire(options: {
    childKey: string;
    source?: { agentId: string; sessionId: string; maxParallel: number };
  }): DelegationSlot {
    if (this.activeChildren.has(options.childKey)) {
      return {
        ok: false,
        status: 409,
        code: 'DELEGATION_IN_PROGRESS',
        message: 'A delegation to this agent is already running for the source session',
      };
    }

    const sourceKey = options.source
      ? `${options.source.agentId}\u0000${options.source.sessionId}`
      : undefined;
    if (sourceKey && options.source) {
      const active = this.activeBySource.get(sourceKey) ?? 0;
      if (active >= options.source.maxParallel) {
        return {
          ok: false,
          status: 429,
          code: 'DELEGATION_LIMIT',
          message: `Source session already has ${active} running delegation(s); limit is ${options.source.maxParallel}`,
        };
      }
      this.activeBySource.set(sourceKey, active + 1);
    }
    this.activeChildren.add(options.childKey);

    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this.activeChildren.delete(options.childKey);
        if (!sourceKey) return;
        const remaining = (this.activeBySource.get(sourceKey) ?? 1) - 1;
        if (remaining > 0) this.activeBySource.set(sourceKey, remaining);
        else this.activeBySource.delete(sourceKey);
      },
    };
  }
}
