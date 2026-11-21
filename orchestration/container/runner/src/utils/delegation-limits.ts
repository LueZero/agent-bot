// Keep in sync with src/orchestrator/delegation-limiter.ts; the Runner image
// cannot import Orchestrator sources, and the Orchestrator is the enforcement point.
export const DEFAULT_MAX_PARALLEL_DELEGATIONS = 2;
export const MAX_PARALLEL_DELEGATIONS_CAP = 8;

export function normalizeMaxParallel(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_PARALLEL_DELEGATIONS;
  return Math.min(MAX_PARALLEL_DELEGATIONS_CAP, Math.max(1, Math.floor(value)));
}
