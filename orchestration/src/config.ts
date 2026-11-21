import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

// ── Server ─────────────────────────────────────────────────────────────────
export const PORT = parseInt(process.env.PORT ?? '9000', 10);
export const HOST = process.env.HOST ?? '0.0.0.0';

// ── Auth ───────────────────────────────────────────────────────────────────
export const JWT_SECRET = process.env.JWT_SECRET ?? 'dev-secret-change-me';
// MEMBER_JWT_SECRET：用來驗證 api 簽發的會員 JWT（HS256）
// 若未設定則回退到 JWT_SECRET（兩邊 secret 相同時可省略）
export const MEMBER_JWT_SECRET = process.env.MEMBER_JWT_SECRET ?? JWT_SECRET;
// API_KEY：前台可直接以 Bearer <API_KEY> 存取，或用 POST /auth/token 換 JWT
export const API_KEY = process.env.API_KEY ?? '';

// ── File sharing ───────────────────────────────────────────────────────────
// 上傳檔案存放於 data/workspace/uploads/<userId>/<fileId>_<name>
// Agent 容器透過 /shared 目錄以唯讀方式存取
export const UPLOAD_ROOT = path.resolve(
  PROJECT_ROOT,
  process.env.UPLOAD_ROOT ?? 'data/workspace/uploads',
);
export const MAX_FILE_SIZE_BYTES = parseInt(
  process.env.MAX_FILE_SIZE_MB ?? '10',
  10,
) * 1024 * 1024;

// ── Session storage ────────────────────────────────────────────────────────
export const SESSION_ROOT = path.resolve(
  PROJECT_ROOT,
  process.env.SESSION_ROOT ?? 'data/sessions',
);
// Sessions are kept until the user deletes them. This only bounds delegated children whose parent
// is not on this node (cross-host caller reset or retired): they are removed after this many idle days.
export const SESSION_MAX_AGE_DAYS = parseInt(
  process.env.SESSION_MAX_AGE_DAYS ?? '30',
  10,
);

// ── Agents config dir ──────────────────────────────────────────────────────
export const AGENTS_DIR = path.resolve(PROJECT_ROOT, 'agents');
export const DATA_DIR = path.resolve(PROJECT_ROOT, 'data');

// ── A2A (Agent-to-Agent) ───────────────────────────────────────────────────
export const ORCHESTRATOR_BASE_URL = process.env.ORCHESTRATOR_BASE_URL ?? `http://localhost:${PORT}`;
export const A2A_SHARED_SECRET = process.env.A2A_SHARED_SECRET ?? 'dev-a2a-secret';
export const DELEGATION_CAPABILITY_SECRET =
  process.env.DELEGATION_CAPABILITY_SECRET ?? A2A_SHARED_SECRET;

// ── 生產環境安全檢查 ──────────────────────────────────────────────────────
// NODE_ENV=production 時強制要求關鍵密鑰已被替換，防止預設值洩漏
const INSECURE_DEFAULTS = new Set([
  'dev-secret-change-me',
  'dev-a2a-secret',
  'change-me-to-a-long-random-string',
  'change-me-a2a-secret',
]);

export function assertProductionSecrets(): void {
  if (process.env.NODE_ENV !== 'production') return;
  const failures: string[] = [];
  if (!process.env.JWT_SECRET || INSECURE_DEFAULTS.has(process.env.JWT_SECRET)) {
    failures.push('JWT_SECRET 使用預設值或未設定');
  }
  if (!process.env.A2A_SHARED_SECRET || INSECURE_DEFAULTS.has(process.env.A2A_SHARED_SECRET)) {
    failures.push('A2A_SHARED_SECRET 使用預設值或未設定');
  }
  if (!DELEGATION_CAPABILITY_SECRET || INSECURE_DEFAULTS.has(DELEGATION_CAPABILITY_SECRET)) {
    failures.push('DELEGATION_CAPABILITY_SECRET 使用預設值或未設定');
  }
  if (!process.env.API_KEY) {
    failures.push('API_KEY 未設定（生產環境需明確設定或設為空字串停用）');
  }
  if (failures.length > 0) {
    console.error('[SECURITY] 生產環境密鑰驗證失敗，拒絕啟動：');
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exit(1);
  }
  console.log('[SECURITY] 生產環境密鑰驗證通過');
}

// 遠端 orchestrator 節點（逗號分隔的 URL）
export const REMOTE_ORCHESTRATORS: string[] = (
  process.env.REMOTE_ORCHESTRATORS ?? ''
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// ── pi agent config dir ────────────────────────────────────────────────────
// Inside container, pi agent dir lives at /agent-config (mounted per agent type)
export const CONTAINER_AGENT_CONFIG_DIR = '/agent-config';
// Inside container, shared files are mounted at /shared
export const CONTAINER_SHARED_DIR = '/shared';
// Inside container, per-session pi session dir
export const CONTAINER_SESSION_DIR = '/sessions';
// Inside container, workspace dir
export const CONTAINER_WORKSPACE_DIR = '/workspace';

// ── PostgreSQL (Scheduler) ──────────────────────────────────────────────────
// 比照 api-main 使用分離的 DB_* 環境變數
export const PG_CONFIG = {
  host:     process.env.DB_HOST     ?? '192.168.71.29',
  port:     parseInt(process.env.DB_PORT ?? '5432', 10),
  user:     process.env.DB_USER     ?? 'postgres',
  password: process.env.DB_PASSWORD ?? 'postgres',
  database: process.env.DB_NAME     ?? 'xxx',
};
// DB_HOST 若明確設定才啟用排程器（避免開發環境誤連）
export const PG_ENABLED = !!process.env.DB_HOST;
// 任務排程最大同時執行數（防止 agent 過載）
export const SCHEDULER_MAX_CONCURRENT = parseInt(
  process.env.SCHEDULER_MAX_CONCURRENT ?? '3',
  10,
);
