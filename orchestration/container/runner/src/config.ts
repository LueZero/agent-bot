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
export const A2A_SHARED_SECRET = process.env.A2A_SHARED_SECRET ?? '';
export const RUNNER_LOGS_DIR = process.env.RUNNER_LOGS_DIR ?? path.join(SESSIONS_DIR, 'logs');
/** Debug only: persist the complete provider payload before each LLM request. */
export const RUNNER_LOG_FULL_PROVIDER_REQUESTS = /^(1|true|yes|on)$/i.test(
  process.env.RUNNER_LOG_FULL_PROVIDER_REQUESTS ?? '',
);
const legacyTimeouts = ['RUNNER_PROMPT_TIMEOUT_MS', 'RUNNER_COMPACTION_TIMEOUT_MS', 'DELEGATE_TIMEOUT_MS']
  .filter(name => process.env[name] !== undefined);
if (legacyTimeouts.length) {
  console.warn(`[execution-policy] Ignoring deprecated environment settings ${legacyTimeouts.join(', ')}; use agents/runtime-policy.json on the Orchestrator.`);
}

/**
 * ORCHESTRATOR_URL 可在啟動時由 index.ts 修改（Docker localhost → host.docker.internal）。
 * ES module live binding 保證所有 import 端都拿到最新值。
 */
export let ORCHESTRATOR_URL = process.env.ORCHESTRATOR_URL ?? 'http://localhost:9000';
export function setOrchestratorUrl(url: string): void { ORCHESTRATOR_URL = url; }
