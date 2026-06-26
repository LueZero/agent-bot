/**
 * PgTaskStore
 *
 * PostgreSQL 實作的任務排程儲存層。
 * 對應 init-pg.sql 建立的 scheduled_task / task_run 表。
 *
 * 依賴 PG_URL 環境變數，若未設定則拋出錯誤。
 */

import pg from 'pg';
import type {
  ScheduledTask,
  TaskRun,
  CreateTaskDto,
  TaskStatus,
  TaskRunStatus,
} from '../types.js';

const { Pool } = pg;

// ── Row 型別（資料庫 snake_case → 應用層 camelCase）──────────────────────────

interface TaskRow {
  id: string;
  owner_user_id: string | null;
  owner_user_key: string;
  agent_id: string;
  agent_folder: string;
  prompt: string;
  schedule_type: string;
  schedule_cron: string | null;
  run_at: Date | null;
  status: string;
  max_retry: number;
  timeout_sec: number;
  tags: string[];
  metadata: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

interface RunRow {
  id: string;
  task_id: string;
  session_id: string | null;
  status: string;
  retry_count: number;
  result: string | null;
  error: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: string | null;
  triggered_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

// ── 轉換函式 ────────────────────────────────────────────────────────────────

function rowToTask(row: TaskRow): ScheduledTask {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id ?? undefined,
    ownerUserKey: row.owner_user_key,
    agentId: row.agent_id,
    agentFolder: row.agent_folder,
    prompt: row.prompt,
    scheduleType: row.schedule_type as ScheduledTask['scheduleType'],
    scheduleCron: row.schedule_cron ?? undefined,
    runAt: row.run_at ?? undefined,
    status: row.status as TaskStatus,
    maxRetry: row.max_retry,
    timeoutSec: row.timeout_sec,
    tags: row.tags ?? [],
    metadata: row.metadata ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToRun(row: RunRow): TaskRun {
  return {
    id: row.id,
    taskId: row.task_id,
    sessionId: row.session_id ?? undefined,
    status: row.status as TaskRunStatus,
    retryCount: row.retry_count,
    result: row.result ?? undefined,
    error: row.error ?? undefined,
    inputTokens: row.input_tokens ?? undefined,
    outputTokens: row.output_tokens ?? undefined,
    costUsd: row.cost_usd != null ? parseFloat(row.cost_usd) : undefined,
    triggeredAt: row.triggered_at,
    startedAt: row.started_at ?? undefined,
    finishedAt: row.finished_at ?? undefined,
  };
}

// ── PgTaskStore ──────────────────────────────────────────────────────────────

export interface PgConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

export class PgTaskStore {
  private pool: pg.Pool;

  constructor(config: PgConfig) {
    this.pool = new Pool(config);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  // ── 權限檢查（呼叫 DB function）─────────────────────────────────────────

  /**
   * 確認 userKey 是否有權對 agentFolder 建立排程
   * 對應 SQL function can_user_schedule(p_user_key, p_agent_folder)
   */
  async canUserSchedule(userKey: string, agentFolder: string): Promise<boolean> {
    const { rows } = await this.pool.query<{ result: boolean }>(
      'SELECT can_user_schedule($1, $2) AS result',
      [userKey, agentFolder],
    );
    return rows[0]?.result ?? false;
  }

  /**
   * 取得 userKey 可排程的所有 agent folder 清單
   */
  async getSchedulableFolders(userKey: string): Promise<string[]> {
    const { rows } = await this.pool.query<{ group_folder: string }>(
      'SELECT group_folder FROM v_user_schedulable_agents WHERE user_key = $1',
      [userKey],
    );
    return rows.map((r) => r.group_folder);
  }

  // ── Task CRUD ────────────────────────────────────────────────────────────

  async createTask(userKey: string, dto: CreateTaskDto): Promise<ScheduledTask> {
    const { rows } = await this.pool.query<TaskRow>(
      `INSERT INTO scheduled_task
         (owner_user_key, agent_id, agent_folder, prompt,
          schedule_type, schedule_cron, run_at,
          status, max_retry, timeout_sec, tags, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7,
               CASE WHEN $5 = 'once' THEN 'pending' ELSE 'active' END,
               $8, $9, $10, $11)
       RETURNING *`,
      [
        userKey,
        dto.agentId,
        dto.agentFolder,
        dto.prompt,
        dto.scheduleType,
        dto.scheduleCron ?? null,
        dto.runAt ? new Date(dto.runAt) : null,
        dto.maxRetry ?? 0,
        dto.timeoutSec ?? 0,
        JSON.stringify(dto.tags ?? []),
        JSON.stringify(dto.metadata ?? {}),
      ],
    );
    return rowToTask(rows[0]);
  }

  async getTask(taskId: string): Promise<ScheduledTask | null> {
    const { rows } = await this.pool.query<TaskRow>(
      'SELECT * FROM scheduled_task WHERE id = $1',
      [taskId],
    );
    return rows[0] ? rowToTask(rows[0]) : null;
  }

  /** 列出使用者的任務（admin 可看全部） */
  async listTasks(userKey: string, isAdmin: boolean, agentFolder?: string): Promise<ScheduledTask[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (!isAdmin) {
      params.push(userKey);
      conditions.push(`owner_user_key = $${params.length}`);
    }
    if (agentFolder) {
      params.push(agentFolder);
      conditions.push(`agent_folder = $${params.length}`);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const { rows } = await this.pool.query<TaskRow>(
      `SELECT * FROM scheduled_task ${where} ORDER BY created_at DESC`,
      params,
    );
    return rows.map(rowToTask);
  }

  async updateTaskStatus(taskId: string, status: TaskStatus): Promise<void> {
    await this.pool.query(
      'UPDATE scheduled_task SET status = $1 WHERE id = $2',
      [status, taskId],
    );
  }

  async deleteTask(taskId: string, userKey: string, isAdmin: boolean): Promise<boolean> {
    const params: unknown[] = [taskId];
    let sql = 'DELETE FROM scheduled_task WHERE id = $1';
    if (!isAdmin) {
      params.push(userKey);
      sql += ` AND owner_user_key = $2`;
    }
    const result = await this.pool.query(sql, params);
    return (result.rowCount ?? 0) > 0;
  }

  /** 取得所有需要觸發的任務（active cron / pending once + run_at <= now） */
  async getDueTasks(): Promise<ScheduledTask[]> {
    const { rows } = await this.pool.query<TaskRow>(
      `SELECT * FROM scheduled_task
       WHERE status = 'active' AND schedule_type = 'cron'
       UNION ALL
       SELECT * FROM scheduled_task
       WHERE status = 'pending' AND schedule_type = 'once'
         AND run_at IS NOT NULL AND run_at <= now()`,
    );
    return rows.map(rowToTask);
  }

  // ── Task Run CRUD ────────────────────────────────────────────────────────

  async createRun(taskId: string): Promise<TaskRun> {
    const { rows } = await this.pool.query<RunRow>(
      `INSERT INTO task_run (task_id, status)
       VALUES ($1, 'queued')
       RETURNING *`,
      [taskId],
    );
    return rowToRun(rows[0]);
  }

  async updateRun(
    runId: string,
    patch: Partial<Pick<TaskRun, 'sessionId' | 'status' | 'result' | 'error' | 'inputTokens' | 'outputTokens' | 'costUsd' | 'startedAt' | 'finishedAt' | 'retryCount'>>,
  ): Promise<void> {
    const setClauses: string[] = [];
    const params: unknown[] = [];

    const fieldMap: Record<string, string> = {
      sessionId: 'session_id',
      status: 'status',
      result: 'result',
      error: 'error',
      inputTokens: 'input_tokens',
      outputTokens: 'output_tokens',
      costUsd: 'cost_usd',
      startedAt: 'started_at',
      finishedAt: 'finished_at',
      retryCount: 'retry_count',
    };

    for (const [key, col] of Object.entries(fieldMap)) {
      if (key in patch) {
        params.push((patch as any)[key]);
        setClauses.push(`${col} = $${params.length}`);
      }
    }

    if (!setClauses.length) return;

    params.push(runId);
    await this.pool.query(
      `UPDATE task_run SET ${setClauses.join(', ')} WHERE id = $${params.length}`,
      params,
    );
  }

  async getRun(runId: string): Promise<TaskRun | null> {
    const { rows } = await this.pool.query<RunRow>(
      'SELECT * FROM task_run WHERE id = $1',
      [runId],
    );
    return rows[0] ? rowToRun(rows[0]) : null;
  }

  /** 取得任務最近 N 筆執行記錄 */
  async listRuns(taskId: string, limit = 20): Promise<TaskRun[]> {
    const { rows } = await this.pool.query<RunRow>(
      'SELECT * FROM task_run WHERE task_id = $1 ORDER BY triggered_at DESC LIMIT $2',
      [taskId, limit],
    );
    return rows.map(rowToRun);
  }
}
