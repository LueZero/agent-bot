-- ═══════════════════════════════════════════════════════════════════════════
-- nanoclaw-pi 任務排程 PostgreSQL Schema
-- 依賴：nanoclaw-api-main init-pg.sql 中的 member / member_group_agent_perm
-- 執行方式: psql -h <host> -U postgres -d xxx -f init-pg.sql
-- ═══════════════════════════════════════════════════════════════════════════

-- ═══════════════════════════════════════════════════════════════════════════
-- 0. 重置（可選）：若要全部重建，取消下方注解後執行
--    task_run 依賴 scheduled_task，scheduled_task 依賴 member
--    正確 DROP 順序：先子表再父表，或加 CASCADE
-- ═══════════════════════════════════════════════════════════════════════════
-- DROP VIEW  IF EXISTS v_user_schedulable_agents;
-- DROP FUNCTION IF EXISTS can_user_schedule(TEXT, TEXT);
-- DROP FUNCTION IF EXISTS purge_old_tasks(INT);
-- DROP TABLE IF EXISTS task_run          CASCADE;
-- DROP TABLE IF EXISTS scheduled_task    CASCADE;
-- ALTER TABLE member_group_agent_perm DROP COLUMN IF EXISTS can_schedule;

-- ═══════════════════════════════════════════════════════════════════════════
-- 1. 擴充代理人群組權限：新增 can_schedule 欄位
--    允許各 RBAC group 對特定 agent 的 group_folder 設定是否能建排程
-- ═══════════════════════════════════════════════════════════════════════════
ALTER TABLE member_group_agent_perm
  ADD COLUMN IF NOT EXISTS can_schedule BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN member_group_agent_perm.can_schedule IS
  '是否允許該群組的成員對此 agent folder 建立任務排程';

-- ═══════════════════════════════════════════════════════════════════════════
-- 2. 任務定義表（scheduled_task）
--    每筆代表一個排程任務（可重複 cron 或單次執行）
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS scheduled_task (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  -- 任務擁有者（對應 member.id；system 任務可為 NULL）
  owner_user_id   UUID REFERENCES member(id) ON DELETE SET NULL,
  -- 任務擁有者的 userId string（對應 JWT payload.userId / sub，方便查詢）
  owner_user_key  TEXT NOT NULL,

  -- 目標代理人（對應 agents/ 目錄名稱，例如 'main', 'ams'）
  agent_id        TEXT NOT NULL,
  -- agent group_folder（對應 member_group_agent_perm.group_folder，用來做存取控制）
  agent_folder    TEXT NOT NULL,

  -- 任務指令（送給 agent 的 prompt）
  prompt          TEXT NOT NULL,

  -- 排程類型
  --   'cron'    → schedule_cron 必填，可重複執行
  --   'once'    → run_at 必填，單次執行
  --   'manual'  → 僅手動觸發
  schedule_type   TEXT NOT NULL DEFAULT 'manual'
                    CHECK (schedule_type IN ('cron', 'once', 'manual')),

  -- cron 表達式（schedule_type = 'cron' 時必填）
  -- 格式：'秒 分 時 日 月 周'（使用 croner 套件）
  -- 範例：'0 9 * * 1-5' = 每週一至五 09:00
  schedule_cron   TEXT,

  -- 單次執行時間（schedule_type = 'once' 時必填）
  run_at          TIMESTAMPTZ,

  -- 任務狀態
  --   'active'    → 正常排程中（cron 持續觸發）
  --   'pending'   → 等待首次執行（once）
  --   'paused'    → 暫停
  --   'done'      → 已完成（once 執行完畢）
  --   'cancelled' → 已取消
  status          TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'pending', 'paused', 'done', 'cancelled')),

  -- 重試設定
  max_retry       INT NOT NULL DEFAULT 0,

  -- 逾時設定（秒；0 = 不限）
  timeout_sec     INT NOT NULL DEFAULT 0,

  -- 標籤（任意 JSON 陣列，例如 ["nightly", "report"]）
  tags            JSONB DEFAULT '[]'::JSONB,

  -- 額外 metadata（例如 {"notifyEmail": "ops@co.com"}）
  metadata        JSONB DEFAULT '{}'::JSONB,

  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_stask_owner     ON scheduled_task(owner_user_key);
CREATE INDEX IF NOT EXISTS idx_stask_agent     ON scheduled_task(agent_id);
CREATE INDEX IF NOT EXISTS idx_stask_folder    ON scheduled_task(agent_folder);
CREATE INDEX IF NOT EXISTS idx_stask_status    ON scheduled_task(status);
CREATE INDEX IF NOT EXISTS idx_stask_run_at    ON scheduled_task(run_at) WHERE run_at IS NOT NULL;

COMMENT ON TABLE scheduled_task IS 'nanoclaw-pi 任務排程定義';

-- ═══════════════════════════════════════════════════════════════════════════
-- 3. 任務執行記錄表（task_run）
--    每次觸發產生一筆執行記錄
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS task_run (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id         UUID NOT NULL REFERENCES scheduled_task(id) ON DELETE CASCADE,

  -- 此次執行使用的 session ID（對應 SessionStore / orchestration session）
  session_id      TEXT,

  -- 執行狀態
  --   'queued'   → 已排入佇列，等待執行
  --   'running'  → 正在執行（agent 已收到訊息）
  --   'done'     → 成功完成
  --   'failed'   → 執行失敗
  --   'timeout'  → 執行逾時
  --   'aborted'  → 手動中止
  status          TEXT NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'running', 'done', 'failed', 'timeout', 'aborted')),

  -- 重試次數（本次執行）
  retry_count     INT NOT NULL DEFAULT 0,

  -- Agent 回應摘要（前 2000 字元）
  result          TEXT,

  -- 錯誤訊息
  error           TEXT,

  -- Token 用量
  input_tokens    INT,
  output_tokens   INT,
  cost_usd        NUMERIC(10, 6),

  triggered_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at      TIMESTAMPTZ,
  finished_at     TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_trun_task_id    ON task_run(task_id);
CREATE INDEX IF NOT EXISTS idx_trun_status     ON task_run(status);
CREATE INDEX IF NOT EXISTS idx_trun_triggered  ON task_run(triggered_at DESC);

COMMENT ON TABLE task_run IS 'nanoclaw-pi 任務每次執行記錄';

-- ═══════════════════════════════════════════════════════════════════════════
-- 4. updated_at 自動更新 trigger
-- ═══════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_stask_updated_at ON scheduled_task;
CREATE OR REPLACE TRIGGER trg_stask_updated_at
  BEFORE UPDATE ON scheduled_task
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ═══════════════════════════════════════════════════════════════════════════
-- 5. 存取控制視圖
--    v_user_schedulable_agents：查詢某 userId 可對哪些 agent_folder 建排程
--    user_key = member UUID（m.id::text），與 JWT sub 欄位一致
--    用法：SELECT * FROM v_user_schedulable_agents WHERE user_key = $1;
-- ═══════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE VIEW v_user_schedulable_agents AS
SELECT DISTINCT
  m.id            AS member_id,
  m.id::text      AS user_key,
  perm.group_folder,
  perm.can_schedule,
  perm.can_chat,
  perm.allowed_agents
FROM member m
JOIN member_group_member mgm ON mgm.member_id = m.id
JOIN member_group_agent_perm perm ON perm.group_id = mgm.group_id
WHERE perm.can_schedule = true
  AND m.is_active = true;

COMMENT ON VIEW v_user_schedulable_agents IS
  '查詢每位 active 使用者可建立排程的 agent folder 清單（user_key = member UUID）';

-- ═══════════════════════════════════════════════════════════════════════════
-- 6. Helper Function：驗證使用者是否有權對某 agent_folder 建排程
--    回傳 TRUE / FALSE
--    用法：SELECT can_user_schedule($1::text, $2::text);
-- ═══════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION can_user_schedule(
  p_user_key    TEXT,
  p_agent_folder TEXT
) RETURNS BOOLEAN AS $$
BEGIN
  -- admin 帳號（is_admin = true）直接通過，支援 UUID 或 username 查詢
  IF EXISTS (
    SELECT 1 FROM member
    WHERE (id::text = p_user_key OR username = p_user_key)
      AND is_admin = true AND is_active = true
  ) THEN
    RETURN TRUE;
  END IF;

  -- 一般帳號：需 group 對 agent_folder 有 can_schedule = true
  -- 支援以 UUID（id）或 username 查詢
  RETURN EXISTS (
    SELECT 1
    FROM member m
    JOIN member_group_member mgm ON mgm.member_id = m.id
    JOIN member_group_agent_perm perm ON perm.group_id = mgm.group_id
    WHERE (m.id::text = p_user_key OR m.username = p_user_key)
      AND m.is_active = true
      AND perm.group_folder = p_agent_folder
      AND perm.can_schedule = true
  );
END;
$$ LANGUAGE plpgsql STABLE;

COMMENT ON FUNCTION can_user_schedule IS
  '驗證 user_key 是否有權對 agent_folder 建立任務排程';

-- ═══════════════════════════════════════════════════════════════════════════
-- 7. 清理已過期的單次任務（30 天前已完成/取消的任務）
--    可定期以 cron job 或 maintenance 腳本呼叫
-- ═══════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION purge_old_tasks(
  p_days INT DEFAULT 30
) RETURNS INT AS $$
DECLARE
  deleted_count INT;
BEGIN
  DELETE FROM scheduled_task
  WHERE schedule_type = 'once'
    AND status IN ('done', 'cancelled')
    AND updated_at < now() - (p_days || ' days')::INTERVAL;
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION purge_old_tasks IS
  '清理超過 N 天的已完成/取消單次任務，預設 30 天';

-- ═══════════════════════════════════════════════════════════════════════════
-- 8. 對話洞察表（session_insight）
--    使用者主動觸發 AI 分析後儲存的摘要與排行榜資料
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS session_insight (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  -- 對應的 session（唯一：一個 session 只能有一筆 insight）
  session_id       TEXT NOT NULL UNIQUE,
  -- 發起分析的使用者
  user_id          TEXT NOT NULL,

  -- 參與此 session 的所有代理人（含 A2A 子代理）
  agents_involved  TEXT[] NOT NULL DEFAULT '{}',

  -- 從 SessionRecord 抓取的元資料快照
  turn_count       INT NOT NULL DEFAULT 0,
  a2a_count        INT NOT NULL DEFAULT 0,   -- 參與 Agent 數減一
  input_tokens     INT NOT NULL DEFAULT 0,
  output_tokens    INT NOT NULL DEFAULT 0,

  -- AI 分析結果（JSONB 保留結構彈性）
  title            TEXT,
  summary          TEXT,
  -- [{ text: string }]
  user_prompts     JSONB NOT NULL DEFAULT '[]',
  -- [{ text: string, why: string }]
  suggested_prompts JSONB NOT NULL DEFAULT '[]',
  -- [{ situation: string, approach: string }]
  qa_patterns      JSONB NOT NULL DEFAULT '[]',
  tags             TEXT[] NOT NULL DEFAULT '{}',

  -- 部分分析旗標：有 Agent 無回應時為 true
  is_partial       BOOLEAN NOT NULL DEFAULT false,

  -- 排行榜欄位
  helpful_votes    INT NOT NULL DEFAULT 0,
  -- 'draft'   → 剛分析完，未決定是否公開
  -- 'private' → 使用者選擇不公開
  -- 'public'  → 公開到排行榜
  status           TEXT NOT NULL DEFAULT 'draft'
                     CHECK (status IN ('draft', 'private', 'public')),

  -- 計算分數（由 score trigger 或 Orchestrator 服務層更新）
  -- 公式：tool_count × 3 + a2a_count × 5 + turn_count × 1
  score            NUMERIC(10,2) NOT NULL DEFAULT 0,

  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_insight_user      ON session_insight(user_id);
CREATE INDEX IF NOT EXISTS idx_insight_status    ON session_insight(status);
CREATE INDEX IF NOT EXISTS idx_insight_score     ON session_insight(score DESC) WHERE status = 'public';
CREATE INDEX IF NOT EXISTS idx_insight_created   ON session_insight(created_at DESC);

COMMENT ON TABLE session_insight IS 'nanoclaw-pi 對話洞察：AI 分析摘要與排行榜資料';
