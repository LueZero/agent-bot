/**
 * Runner 基礎設定
 *
 * 只包含基礎架構的 env 常數。
 * 模型/Provider 設定請見 agent-config.ts（由 agent.json 驅動，不依賴 env）。
 */
import path from 'path';

// ── Infrastructure ────────────────────────────────────────────────────────────
export const PORT            = parseInt(process.env.PORT ?? '3000', 10);
export const AGENT_ID        = process.env.AGENT_ID ?? 'default';
export const AGENT_DIR       = process.env.AGENT_DIR ?? path.join(process.cwd(), 'agent-config');
export const SESSIONS_DIR    = process.env.SESSIONS_DIR ?? path.join(process.cwd(), 'sessions');
export const WORKSPACE_BASE  = process.env.WORKSPACE_DIR ?? path.join(process.cwd(), 'workspace');
export const SHARED_DIR      = process.env.SHARED_DIR ?? '/shared';
export const RUNNER_LOGS_DIR = process.env.RUNNER_LOGS_DIR ?? path.join(SESSIONS_DIR, 'logs');
/** Debug only: persist the complete provider payload before each LLM request. */
export const RUNNER_LOG_FULL_PROVIDER_REQUESTS = /^(1|true|yes|on)$/i.test(
  process.env.RUNNER_LOG_FULL_PROVIDER_REQUESTS ?? '',
);
export const RUNNER_PROMPT_TIMEOUT_MS  = parseInt(process.env.RUNNER_PROMPT_TIMEOUT_MS  ?? '300000', 10);
/** Compaction-only watchdog. Set to 0 to disable; independent of the prompt timeout. */
export const RUNNER_COMPACTION_TIMEOUT_MS = parseInt(process.env.RUNNER_COMPACTION_TIMEOUT_MS ?? '300000', 10);
/** 委派其他代理人的預設 timeout（ms）。應 ≤ RUNNER_PROMPT_TIMEOUT_MS，讓 runner 先逾時而非委派層先切斷 */
export const DELEGATE_TIMEOUT_MS = parseInt(process.env.DELEGATE_TIMEOUT_MS ?? '270000', 10);

// ── A2A ───────────────────────────────────────────────────────────────────────
export const A2A_SHARED_SECRET = process.env.A2A_SHARED_SECRET ?? 'dev-a2a-secret';

/**
 * ORCHESTRATOR_URL 可在啟動時由 index.ts 修改（Docker localhost → host.docker.internal）。
 * ES module live binding 保證所有 import 端都拿到最新值。
 */
export let ORCHESTRATOR_URL = process.env.ORCHESTRATOR_URL ?? 'http://localhost:9000';
export function setOrchestratorUrl(url: string): void { ORCHESTRATOR_URL = url; }
