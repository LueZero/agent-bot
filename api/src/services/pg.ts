/**
 * pg.ts
 * PostgreSQL 連線池（xxx database）
 * 會員、權限、API 金鑰、Passkey 等表都存在這裡。
 */
import pg from "pg";
import { config } from "../config.js";

const { Pool } = pg;

export const pool = new Pool({
  host: config.pg.host,
  port: config.pg.port,
  user: config.pg.user,
  password: config.pg.password,
  database: config.pg.database,
  max: 20,
  // 閒置連線超過 30s 釋放
  idleTimeoutMillis: 30_000,
  // 取得連線超時：10s（PG 重啟 / 網路抖動時 5s 太緊）
  connectionTimeoutMillis: 10_000,
  // TCP keepalive：防止防火牆/NAT 靜默斷開（多數防火牆 60s idle 才砍，10s 內就送 probe 最安全）
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
});

pool.on('error', (err) => {
  console.error('[pg] Unexpected error on idle client:', err.message);
});

const RETRYABLE_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE',
  'CONNECTION_ENDED', 'CONNECTION_DESTROYED',
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '08006', // connection_failure
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08004', // sqlserver_rejected_establishment_of_sqlconnection
]);

function isRetryable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  if (code && RETRYABLE_CODES.has(code)) return true;
  const msg = err.message || '';
  if (msg.includes('Connection terminated')) return true;
  if (msg.includes('connection timeout')) return true;
  if (msg.includes('Client has encountered a connection error')) return true;
  // pg 將原始錯誤包在 cause 裡（例：Connection terminated due to connection timeout）
  const cause = (err as { cause?: unknown }).cause;
  if (cause instanceof Error && cause !== err) return isRetryable(cause);
  return false;
}

const MAX_RETRY = 3;
const RETRY_DELAY_MS = [100, 300, 800];

async function runWithRetry<R>(fn: () => Promise<R>): Promise<R> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_RETRY; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === MAX_RETRY || !isRetryable(err)) break;
      const delay = RETRY_DELAY_MS[attempt] ?? 1000;
      console.warn(
        `[pg] retryable error (attempt ${attempt + 1}/${MAX_RETRY}): ` +
          `${(err as Error).message}; retrying in ${delay}ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastErr;
}

/**
 * 便利查詢函式（回傳 rows[]）
 * 遇到連線錯誤最多自動重試 3 次（指數退避）
 */
export async function query<T = Record<string, unknown>>(
  sql: string,
  params?: unknown[],
): Promise<T[]> {
  return runWithRetry(async () => {
    const res = await pool.query(sql, params);
    return res.rows as T[];
  });
}

/**
 * 便利查詢函式（回傳第一筆或 undefined）
 */
export async function queryOne<T = Record<string, unknown>>(
  sql: string,
  params?: unknown[],
): Promise<T | undefined> {
  return runWithRetry(async () => {
    const res = await pool.query(sql, params);
    return (res.rows[0] as T) ?? undefined;
  });
}

/**
 * 便利執行函式（回傳 rowCount）
 */
export async function execute(
  sql: string,
  params?: unknown[],
): Promise<number> {
  return runWithRetry(async () => {
    const res = await pool.query(sql, params);
    return res.rowCount ?? 0;
  });
}

/**
 * 初始化 PG Schema（CREATE TABLE IF NOT EXISTS）
 * 在 server 啟動時呼叫一次
 */
export async function initPgSchema(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS member (
        id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        username      TEXT NOT NULL UNIQUE,
        display_name  TEXT NOT NULL,
        email         TEXT,
        department    TEXT,
        company       TEXT,
        password_hash TEXT,
        auth_source   TEXT NOT NULL DEFAULT 'manual',
        is_admin      BOOLEAN NOT NULL DEFAULT false,
        is_active     BOOLEAN NOT NULL DEFAULT true,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
        created_by    TEXT,
        last_login_at TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS member_group (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name        TEXT NOT NULL UNIQUE,
        description TEXT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS member_group_member (
        group_id  UUID NOT NULL REFERENCES member_group(id) ON DELETE CASCADE,
        member_id UUID NOT NULL REFERENCES member(id) ON DELETE CASCADE,
        joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (group_id, member_id)
      );
      CREATE INDEX IF NOT EXISTS idx_mgm_member ON member_group_member(member_id);

      CREATE TABLE IF NOT EXISTS member_group_page_perm (
        group_id UUID NOT NULL REFERENCES member_group(id) ON DELETE CASCADE,
        menu_key TEXT NOT NULL,
        allowed  BOOLEAN NOT NULL DEFAULT false,
        UNIQUE (group_id, menu_key)
      );
      CREATE INDEX IF NOT EXISTS idx_mgpp_group ON member_group_page_perm(group_id);

      CREATE TABLE IF NOT EXISTS member_group_agent_perm (
        group_id            UUID NOT NULL REFERENCES member_group(id) ON DELETE CASCADE,
        group_folder        TEXT NOT NULL,
        can_view            BOOLEAN NOT NULL DEFAULT false,
        can_chat            BOOLEAN NOT NULL DEFAULT false,
        can_upload          BOOLEAN NOT NULL DEFAULT false,
        can_select_agent    BOOLEAN NOT NULL DEFAULT true,
        can_switch_session  BOOLEAN NOT NULL DEFAULT true,
        can_view_history    BOOLEAN NOT NULL DEFAULT true,
        can_slash_cmd       BOOLEAN NOT NULL DEFAULT false,
        allowed_agents      JSONB DEFAULT NULL,
        max_file_size_mb    INT DEFAULT NULL,
        UNIQUE (group_id, group_folder)
      );
      CREATE INDEX IF NOT EXISTS idx_mgap_group ON member_group_agent_perm(group_id);

      CREATE TABLE IF NOT EXISTS api_user (
        id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name       TEXT NOT NULL,
        api_key    TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_used  TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS passkey_credential (
        id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        credential_id TEXT NOT NULL UNIQUE,
        public_key    TEXT NOT NULL,
        counter       INT NOT NULL DEFAULT 0,
        user_id       TEXT NOT NULL,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_used     TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS webauthn_challenge (
        challenge  TEXT PRIMARY KEY,
        user_id    TEXT,
        type       TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        expires_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_webauthn_challenge_expires ON webauthn_challenge(expires_at);

      CREATE TABLE IF NOT EXISTS member_token_blacklist (
        jti        TEXT PRIMARY KEY,
        expires_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_token_blacklist_expires ON member_token_blacklist(expires_at);
    `);
  } finally {
    client.release();
  }
}
