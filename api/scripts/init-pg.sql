-- ═══════════════════════════════════════════════════════════════════════════
-- NanoClaw 權限系統 PostgreSQL Schema（RBAC 群組版）
-- Database: iotclaw
-- 執行方式: psql -h <host> -U postgres -f init-pg.sql
-- ═══════════════════════════════════════════════════════════════════════════

-- 建立 database（若已存在則跳過）
-- CREATE DATABASE iotclaw;
-- \c iotclaw

-- ═══════════════════════════════════════════════════════════════════════════
-- 0. 移除舊版 per-user 權限表（升級用；全新安裝無影響）
-- ═══════════════════════════════════════════════════════════════════════════
DROP TABLE IF EXISTS menu_permission CASCADE;
DROP TABLE IF EXISTS group_action_permission CASCADE;
DROP TABLE IF EXISTS group_default_policy CASCADE;

-- ═══════════════════════════════════════════════════════════════════════════
-- 1. 會員主表
-- ═══════════════════════════════════════════════════════════════════════════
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

-- 若從舊版升級：
-- ALTER TABLE member ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT false;
-- UPDATE member SET is_admin = true WHERE role = 'admin';
-- ALTER TABLE member DROP COLUMN IF EXISTS role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 2. 會員群組（RBAC 群組）
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS member_group (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT NOT NULL UNIQUE,
  description TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ═══════════════════════════════════════════════════════════════════════════
-- 3. 群組成員（多對多）
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS member_group_member (
  group_id  UUID NOT NULL REFERENCES member_group(id) ON DELETE CASCADE,
  member_id UUID NOT NULL REFERENCES member(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, member_id)
);

CREATE INDEX IF NOT EXISTS idx_mgm_member ON member_group_member(member_id);

-- ═══════════════════════════════════════════════════════════════════════════
-- 4. 群組頁面權限
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS member_group_page_perm (
  group_id UUID NOT NULL REFERENCES member_group(id) ON DELETE CASCADE,
  menu_key TEXT NOT NULL,
  allowed  BOOLEAN NOT NULL DEFAULT false,
  UNIQUE (group_id, menu_key)
);

CREATE INDEX IF NOT EXISTS idx_mgpp_group ON member_group_page_perm(group_id);

-- menu_key 對照:
--   'dashboard'        → /
--   'groups'           → /groups
--   'chat'             → /chat
--   'board'            → /board
--   'monitor'          → /monitor
--   'settings'         → /settings
--   'diagnostic'       → /diagnostic
--   'members'          → /members
--   'fcs.hotspot'      → /hotspot
--   'fcs.mosaic'       → /mosaic
--   'ams'              → /ams
--   'ams.dashboard'    → /ams/dashboard
--   'ams.history'      → /ams/history
--   'ams.settings'     → /ams/settings
--   'ams.contacts'     → /ams/contacts
--   'ams.groups'       → /ams/groups
--   'ams.voice-call'   → /ams/voice-call
--   'ams.factories'    → /ams/factories
--   'ams.devices'      → /ams/devices
--   'ams.audit'        → /ams/audit
--   'ams.system'       → /ams/system
--   'ams.control'      → /ams/control

-- ═══════════════════════════════════════════════════════════════════════════
-- 5. 群組代理人權限（per RBAC-group × per nanoclaw-group-folder）
-- ═══════════════════════════════════════════════════════════════════════════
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
  can_schedule        BOOLEAN NOT NULL DEFAULT false,
  allowed_agents      JSONB DEFAULT NULL,
  max_file_size_mb    INT DEFAULT NULL,
  UNIQUE (group_id, group_folder)
);

CREATE INDEX IF NOT EXISTS idx_mgap_group ON member_group_agent_perm(group_id);

-- ═══════════════════════════════════════════════════════════════════════════
-- 6. API 金鑰
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS api_user (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT NOT NULL,
  api_key    TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used  TIMESTAMPTZ
);

-- ═══════════════════════════════════════════════════════════════════════════
-- 7. Passkey / WebAuthn
-- ═══════════════════════════════════════════════════════════════════════════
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

-- ═══════════════════════════════════════════════════════════════════════════
-- 8. JWT Token 黑名單（登出）
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS member_token_blacklist (
  jti        TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_token_blacklist_expires ON member_token_blacklist(expires_at);

-- ═══════════════════════════════════════════════════════════════════════════
-- 9. 預設資料
-- ═══════════════════════════════════════════════════════════════════════════

-- 預設 admin 帳號（密碼: admin，首次登入後請立即更改）
-- bcrypt hash of 'admin' with cost 12
INSERT INTO member (username, display_name, auth_source, is_admin, is_active, password_hash)
VALUES ('admin', 'System Admin', 'manual', true, true,
        '$2b$12$QaA6AN3XQ8lZlJYCdxzRy.Hd2q0KgnPAM.G1a9DJWsOQp5sL1bLGC')
ON CONFLICT (username) DO NOTHING;
