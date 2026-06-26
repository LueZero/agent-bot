/**
 * memberDb.ts
 * PostgreSQL 版會員 / RBAC 群組權限 / API 金鑰 / Passkey CRUD
 * 權限改為群組繼承制：member_group → member_group_member → member_group_page_perm / member_group_agent_perm
 */
import { pool, query, queryOne, execute } from "./pg.js";
import type { ApiUser, PasskeyCredential } from "../types/index.js";

// ── Row 型別 ──────────────────────────────────────────────────────────────────

export interface MemberRow {
  id: string;
  username: string;
  display_name: string;
  email: string | null;
  department: string | null;
  company: string | null;
  password_hash: string | null;
  auth_source: "ad" | "manual";
  is_admin: boolean;
  is_active: boolean;
  created_at: string;
  created_by: string | null;
  last_login_at: string | null;
}

export interface MemberGroupRow {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
}

export interface MemberGroupPagePermRow {
  group_id: string;
  menu_key: string;
  allowed: boolean;
}

export interface MemberGroupAgentPermRow {
  group_id: string;
  group_folder: string;
  can_view: boolean;
  can_chat: boolean;
  can_upload: boolean;
  can_select_agent: boolean;
  can_switch_session: boolean;
  can_view_history: boolean;
  can_slash_cmd: boolean;
  can_schedule: boolean;
  allowed_agents: string[] | null;
  max_file_size_mb: number | null;
}

/** Agent permission DTO (camelCase, used by API/frontend) */
export interface AgentPermissionDto {
  groupFolder: string;
  canView: boolean;
  canChat: boolean;
  canUpload: boolean;
  canSelectAgent: boolean;
  canSwitchSession: boolean;
  canViewHistory: boolean;
  canSlashCmd: boolean;
  canSchedule: boolean;
  allowedAgents: string[] | null;
  maxFileSizeMb: number | null;
}

/** Omit password_hash before returning to API consumers */
export type MemberPublic = Omit<MemberRow, "password_hash">;

export function toPublic(row: MemberRow): MemberPublic {
  const { password_hash: _, ...rest } = row;
  return rest;
}

// ── Member CRUD ───────────────────────────────────────────────────────────────

export async function getMemberByUsername(username: string): Promise<MemberRow | undefined> {
  return queryOne<MemberRow>("SELECT * FROM member WHERE username = $1", [username]);
}

export async function getMemberById(id: string): Promise<MemberRow | undefined> {
  return queryOne<MemberRow>("SELECT * FROM member WHERE id = $1", [id]);
}

export async function createMember(data: {
  username: string;
  displayName: string;
  email?: string;
  department?: string;
  company?: string;
  passwordHash?: string;
  authSource: "ad" | "manual";
  isAdmin?: boolean;
  isActive?: boolean;
  createdBy?: string | null;
}): Promise<MemberPublic> {
  const row = await queryOne<MemberRow>(
    `INSERT INTO member
       (username, display_name, email, department, company,
        password_hash, auth_source, is_admin, is_active, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     RETURNING *`,
    [
      data.username,
      data.displayName,
      data.email ?? null,
      data.department ?? null,
      data.company ?? null,
      data.passwordHash ?? null,
      data.authSource,
      data.isAdmin ?? false,
      data.isActive ?? true,
      data.createdBy ?? null,
    ],
  );
  return toPublic(row!);
}

export async function updateMemberAdInfo(
  username: string,
  info: { displayName: string; email: string; department: string; company: string },
): Promise<void> {
  await execute(
    "UPDATE member SET display_name=$1, email=$2, department=$3, company=$4 WHERE username=$5",
    [info.displayName, info.email, info.department, info.company, username],
  );
}

export async function updateMemberLastLogin(id: string): Promise<void> {
  await execute("UPDATE member SET last_login_at=now() WHERE id=$1", [id]);
}

export async function updateMemberAdmin(id: string, isAdmin: boolean): Promise<void> {
  await execute("UPDATE member SET is_admin=$1 WHERE id=$2", [isAdmin, id]);
}

export async function updateMemberActive(id: string, isActive: boolean): Promise<void> {
  await execute("UPDATE member SET is_active=$1 WHERE id=$2", [isActive, id]);
}

export async function updateMemberPasswordHash(id: string, hash: string): Promise<void> {
  await execute("UPDATE member SET password_hash=$1 WHERE id=$2", [hash, id]);
}

export async function listMembers(filters: {
  isAdmin?: boolean;
  isActive?: boolean;
  page?: number;
  limit?: number;
}): Promise<{ items: MemberPublic[]; total: number }> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  let idx = 1;

  if (filters.isAdmin !== undefined) {
    conditions.push(`is_admin = $${idx++}`);
    params.push(filters.isAdmin);
  }
  if (filters.isActive !== undefined) {
    conditions.push(`is_active = $${idx++}`);
    params.push(filters.isActive);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const countRow = await queryOne<{ cnt: string }>(
    `SELECT COUNT(*) AS cnt FROM member ${where}`,
    params,
  );
  const total = parseInt(countRow?.cnt ?? "0", 10);

  const limit = filters.limit ?? 50;
  const offset = ((filters.page ?? 1) - 1) * limit;

  const rows = await query<MemberRow>(
    `SELECT * FROM member ${where} ORDER BY created_at DESC LIMIT $${idx++} OFFSET $${idx++}`,
    [...params, limit, offset],
  );

  return { items: rows.map(toPublic), total };
}

// ── Member Group CRUD ─────────────────────────────────────────────────────────

export async function createMemberGroup(name: string, description?: string): Promise<MemberGroupRow> {
  const row = await queryOne<MemberGroupRow>(
    `INSERT INTO member_group (name, description) VALUES ($1, $2) RETURNING *`,
    [name, description ?? null],
  );
  return row!;
}

export async function updateMemberGroup(id: string, name: string, description?: string): Promise<void> {
  await execute(
    "UPDATE member_group SET name=$1, description=$2 WHERE id=$3",
    [name, description ?? null, id],
  );
}

export async function deleteMemberGroup(id: string): Promise<void> {
  await execute("DELETE FROM member_group WHERE id=$1", [id]);
}

export async function listMemberGroups(): Promise<(MemberGroupRow & { member_count: number })[]> {
  return query<MemberGroupRow & { member_count: number }>(
    `SELECT g.*, COALESCE(c.cnt, 0)::int AS member_count
     FROM member_group g
     LEFT JOIN (SELECT group_id, COUNT(*) AS cnt FROM member_group_member GROUP BY group_id) c
       ON c.group_id = g.id
     ORDER BY g.name`,
  );
}

export async function getMemberGroupById(id: string): Promise<MemberGroupRow | undefined> {
  return queryOne<MemberGroupRow>("SELECT * FROM member_group WHERE id = $1", [id]);
}

// ── Group Membership ──────────────────────────────────────────────────────────

export async function addMemberToGroup(groupId: string, memberId: string): Promise<void> {
  await execute(
    `INSERT INTO member_group_member (group_id, member_id) VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [groupId, memberId],
  );
}

export async function removeMemberFromGroup(groupId: string, memberId: string): Promise<void> {
  await execute(
    "DELETE FROM member_group_member WHERE group_id=$1 AND member_id=$2",
    [groupId, memberId],
  );
}

export async function getGroupMembers(groupId: string): Promise<MemberPublic[]> {
  const rows = await query<MemberRow>(
    `SELECT m.* FROM member m
     JOIN member_group_member mgm ON mgm.member_id = m.id
     WHERE mgm.group_id = $1
     ORDER BY m.display_name`,
    [groupId],
  );
  return rows.map(toPublic);
}

export async function getMemberGroups(memberId: string): Promise<MemberGroupRow[]> {
  return query<MemberGroupRow>(
    `SELECT g.* FROM member_group g
     JOIN member_group_member mgm ON mgm.group_id = g.id
     WHERE mgm.member_id = $1
     ORDER BY g.name`,
    [memberId],
  );
}

/** 查某群組所有成員 ID（內部用，broadcast 用） */
export async function getGroupMemberIds(groupId: string): Promise<string[]> {
  const rows = await query<{ member_id: string }>(
    "SELECT member_id FROM member_group_member WHERE group_id = $1",
    [groupId],
  );
  return rows.map((r) => r.member_id);
}

// ── Group Page Permissions ────────────────────────────────────────────────────

export async function getGroupPagePermissions(
  groupId: string,
): Promise<MemberGroupPagePermRow[]> {
  return query<MemberGroupPagePermRow>(
    "SELECT * FROM member_group_page_perm WHERE group_id = $1",
    [groupId],
  );
}

export async function upsertGroupPagePermissions(
  groupId: string,
  perms: { menuKey: string; allowed: boolean }[],
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM member_group_page_perm WHERE group_id = $1", [groupId]);
    for (const p of perms) {
      await client.query(
        `INSERT INTO member_group_page_perm (group_id, menu_key, allowed) VALUES ($1, $2, $3)`,
        [groupId, p.menuKey, p.allowed],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// ── Group Agent Permissions ───────────────────────────────────────────────────

export async function getGroupAgentPermissions(
  groupId: string,
): Promise<MemberGroupAgentPermRow[]> {
  return query<MemberGroupAgentPermRow>(
    "SELECT * FROM member_group_agent_perm WHERE group_id = $1",
    [groupId],
  );
}

export async function upsertGroupAgentPermissions(
  groupId: string,
  perms: AgentPermissionDto[],
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM member_group_agent_perm WHERE group_id = $1", [groupId]);
    for (const p of perms) {
      await client.query(
        `INSERT INTO member_group_agent_perm
           (group_id, group_folder, can_view, can_chat, can_upload,
            can_select_agent, can_switch_session, can_view_history,
            can_slash_cmd, can_schedule, allowed_agents, max_file_size_mb)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          groupId,
          p.groupFolder,
          p.canView,
          p.canChat,
          p.canUpload,
          p.canSelectAgent,
          p.canSwitchSession,
          p.canViewHistory,
          p.canSlashCmd,
          p.canSchedule ?? false,
          p.allowedAgents ? JSON.stringify(p.allowedAgents) : null,
          p.maxFileSizeMb,
        ],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// ── Permission Resolution（聯集）──────────────────────────────────────────────

/**
 * 解析使用者的頁面權限（聯集所有群組）。
 * 回傳已允許的 menu_key 列表。
 */
export async function resolveMemberPagePermissions(memberId: string): Promise<string[]> {
  const rows = await query<{ menu_key: string }>(
    `SELECT DISTINCT pp.menu_key
     FROM member_group_page_perm pp
     JOIN member_group_member mgm ON mgm.group_id = pp.group_id
     WHERE mgm.member_id = $1 AND pp.allowed = true`,
    [memberId],
  );
  return rows.map((r) => r.menu_key);
}

/**
 * 解析使用者的代理人權限（聯集所有群組）。
 * 每個 group_folder 做 boolean OR。
 */
export async function resolveMemberAgentPermissions(memberId: string): Promise<AgentPermissionDto[]> {
  const rows = await query<{
    group_folder: string;
    can_view: boolean;
    can_chat: boolean;
    can_upload: boolean;
    can_select_agent: boolean;
    can_switch_session: boolean;
    can_view_history: boolean;
    can_slash_cmd: boolean;
    allowed_agents: string[] | null;
    max_file_size_mb: number | null;
  }>(
    `SELECT
       ap.group_folder,
       BOOL_OR(ap.can_view) AS can_view,
       BOOL_OR(ap.can_chat) AS can_chat,
       BOOL_OR(ap.can_upload) AS can_upload,
       BOOL_OR(ap.can_select_agent) AS can_select_agent,
       BOOL_OR(ap.can_switch_session) AS can_switch_session,
       BOOL_OR(ap.can_view_history) AS can_view_history,
       BOOL_OR(ap.can_slash_cmd) AS can_slash_cmd,
       BOOL_OR(ap.can_schedule) AS can_schedule,
       NULL AS allowed_agents,
       MAX(ap.max_file_size_mb) AS max_file_size_mb
     FROM member_group_agent_perm ap
     JOIN member_group_member mgm ON mgm.group_id = ap.group_id
     WHERE mgm.member_id = $1
     GROUP BY ap.group_folder`,
    [memberId],
  );

  return rows.map((r) => ({
    groupFolder: r.group_folder,
    canView: r.can_view,
    canChat: r.can_chat,
    canUpload: r.can_upload,
    canSelectAgent: r.can_select_agent,
    canSwitchSession: r.can_switch_session,
    canViewHistory: r.can_view_history,
    canSlashCmd: r.can_slash_cmd,
    canSchedule: (r as any).can_schedule ?? false,
    allowedAgents: r.allowed_agents,
    maxFileSizeMb: r.max_file_size_mb,
  }));
}

/**
 * 解析特定 group_folder 的權限（聯集）。
 * 用於 API route guard。
 */
export async function resolveMemberAgentPermissionForFolder(
  memberId: string,
  groupFolder: string,
): Promise<AgentPermissionDto> {
  const row = await queryOne<{
    can_view: boolean;
    can_chat: boolean;
    can_upload: boolean;
    can_select_agent: boolean;
    can_switch_session: boolean;
    can_view_history: boolean;
    can_slash_cmd: boolean;
    max_file_size_mb: number | null;
  }>(
    `SELECT
       BOOL_OR(ap.can_view) AS can_view,
       BOOL_OR(ap.can_chat) AS can_chat,
       BOOL_OR(ap.can_upload) AS can_upload,
       BOOL_OR(ap.can_select_agent) AS can_select_agent,
       BOOL_OR(ap.can_switch_session) AS can_switch_session,
       BOOL_OR(ap.can_view_history) AS can_view_history,
       BOOL_OR(ap.can_slash_cmd) AS can_slash_cmd,
       BOOL_OR(ap.can_schedule) AS can_schedule,
       MAX(ap.max_file_size_mb) AS max_file_size_mb
     FROM member_group_agent_perm ap
     JOIN member_group_member mgm ON mgm.group_id = ap.group_id
     WHERE mgm.member_id = $1 AND ap.group_folder = $2`,
    [memberId, groupFolder],
  );

  if (!row || row.can_view === null) {
    return {
      groupFolder,
      canView: false, canChat: false, canUpload: false,
      canSelectAgent: false, canSwitchSession: false, canViewHistory: false,
      canSlashCmd: false, canSchedule: false, allowedAgents: null, maxFileSizeMb: null,
    };
  }

  return {
    groupFolder,
    canView: row.can_view,
    canChat: row.can_chat,
    canUpload: row.can_upload,
    canSelectAgent: row.can_select_agent,
    canSwitchSession: row.can_switch_session,
    canViewHistory: row.can_view_history,
    canSlashCmd: row.can_slash_cmd,
    canSchedule: (row as any).can_schedule ?? false,
    allowedAgents: null,
    maxFileSizeMb: row.max_file_size_mb,
  };
}

// ── API User (API Key) ────────────────────────────────────────────────────────

export async function getApiUserByKey(apiKey: string): Promise<ApiUser | undefined> {
  const row = await queryOne<{
    id: string; name: string; created_at: string; last_used: string | null;
  }>("SELECT id, name, created_at, last_used FROM api_user WHERE api_key = $1", [apiKey]);

  if (row) {
    // fire-and-forget: 更新 last_used
    execute("UPDATE api_user SET last_used=now() WHERE api_key=$1", [apiKey]).catch(() => {});
    return {
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      lastUsed: row.last_used || undefined,
    };
  }
  return undefined;
}

export async function createApiUser(name: string, apiKey: string): Promise<ApiUser> {
  const row = await queryOne<{ id: string; created_at: string }>(
    "INSERT INTO api_user (name, api_key) VALUES ($1, $2) RETURNING id, created_at",
    [name, apiKey],
  );
  return { id: row!.id, name, createdAt: row!.created_at };
}

export async function getAllApiKeys(): Promise<string[]> {
  const rows = await query<{ api_key: string }>(
    "SELECT api_key FROM api_user WHERE api_key IS NOT NULL",
  );
  return rows.map((r) => r.api_key);
}

export async function getApiUserById(userId: string): Promise<ApiUser | undefined> {
  const row = await queryOne<{
    id: string; name: string; created_at: string; last_used: string | null;
  }>("SELECT id, name, created_at, last_used FROM api_user WHERE id = $1", [userId]);

  if (row) {
    return {
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      lastUsed: row.last_used || undefined,
    };
  }
  return undefined;
}

// ── Passkey Credentials ───────────────────────────────────────────────────────

export async function storePasskeyCredential(
  cred: Omit<PasskeyCredential, "lastUsed">,
): Promise<void> {
  await execute(
    `INSERT INTO passkey_credential (id, credential_id, public_key, counter, user_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [cred.id, cred.credentialId, cred.publicKey, cred.counter, cred.userId, cred.createdAt],
  );
}

export async function getPasskeyCredential(
  credentialId: string,
): Promise<PasskeyCredential | undefined> {
  const row = await queryOne<{
    id: string; credential_id: string; public_key: string;
    counter: number; user_id: string; created_at: string; last_used: string | null;
  }>("SELECT * FROM passkey_credential WHERE credential_id = $1", [credentialId]);
  if (!row) return undefined;
  return {
    id: row.id,
    credentialId: row.credential_id,
    publicKey: row.public_key,
    counter: row.counter,
    userId: row.user_id,
    createdAt: row.created_at,
    lastUsed: row.last_used || undefined,
  };
}

export async function getPasskeyCredentialsForUser(
  userId: string,
): Promise<PasskeyCredential[]> {
  const rows = await query<{
    id: string; credential_id: string; public_key: string;
    counter: number; user_id: string; created_at: string; last_used: string | null;
  }>("SELECT * FROM passkey_credential WHERE user_id = $1", [userId]);
  return rows.map((r) => ({
    id: r.id,
    credentialId: r.credential_id,
    publicKey: r.public_key,
    counter: r.counter,
    userId: r.user_id,
    createdAt: r.created_at,
    lastUsed: r.last_used || undefined,
  }));
}

export async function updatePasskeyCounter(
  credentialId: string,
  newCounter: number,
): Promise<void> {
  await execute(
    "UPDATE passkey_credential SET counter=$1, last_used=now() WHERE credential_id=$2",
    [newCounter, credentialId],
  );
}

// ── WebAuthn Challenges ───────────────────────────────────────────────────────

export async function storeChallenge(
  challenge: string,
  userId: string | null,
  type: "registration" | "authentication",
): Promise<void> {
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  await execute(
    `INSERT INTO webauthn_challenge (challenge, user_id, type, expires_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT(challenge) DO UPDATE SET
       user_id=EXCLUDED.user_id, type=EXCLUDED.type, expires_at=EXCLUDED.expires_at`,
    [challenge, userId, type, expiresAt],
  );
}

export async function getAndDeleteChallenge(
  challenge: string,
): Promise<{ userId: string | null; type: string } | undefined> {
  const row = await queryOne<{
    user_id: string | null; type: string; expires_at: string;
  }>("SELECT user_id, type, expires_at FROM webauthn_challenge WHERE challenge = $1", [challenge]);

  if (row) {
    await execute("DELETE FROM webauthn_challenge WHERE challenge = $1", [challenge]);
    if (new Date(row.expires_at) < new Date()) return undefined;
    return { userId: row.user_id, type: row.type };
  }
  return undefined;
}

export async function cleanupExpiredChallenges(): Promise<void> {
  await execute("DELETE FROM webauthn_challenge WHERE expires_at < now()");
}

// ── Token Blacklist ───────────────────────────────────────────────────────────

export async function blacklistToken(jti: string, expiresAt: string): Promise<void> {
  await execute(
    `INSERT INTO member_token_blacklist (jti, expires_at) VALUES ($1, $2)
     ON CONFLICT(jti) DO NOTHING`,
    [jti, expiresAt],
  );
}

export async function isTokenBlacklisted(jti: string): Promise<boolean> {
  const row = await queryOne<{ jti: string }>(
    "SELECT jti FROM member_token_blacklist WHERE jti=$1",
    [jti],
  );
  return row !== undefined;
}

export async function cleanupExpiredTokens(): Promise<void> {
  await execute("DELETE FROM member_token_blacklist WHERE expires_at < now()");
}

// ── 組合查詢：memberMe（含 resolved permissions）────────────────────────────

export async function getMemberMeData(memberId: string) {
  const member = await getMemberById(memberId);
  if (!member) return null;
  const { password_hash: _, ...pub } = member;
  const permissions = await resolveMemberAgentPermissions(memberId);
  const menuPermissions = await resolveMemberPagePermissions(memberId);
  return {
    ...pub,
    permissions,
    menuPermissions,
  };
}
