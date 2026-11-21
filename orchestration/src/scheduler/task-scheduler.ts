/**
 * TaskScheduler
 *
 * 任務排程引擎，負責：
 *  - 管理 cron 任務（使用 croner 套件）
 *  - 觸發任務執行（建立 session → 送訊息給 agent → 記錄結果）
 *  - 並發控制（SCHEDULER_MAX_CONCURRENT）
 *  - 重試機制
 */

import { Cron } from 'croner';
import fetch from 'node-fetch';
import crypto from 'crypto';
import { SCHEDULER_MAX_CONCURRENT } from '../config.js';
import { eventLog } from '../logger.js';
import { issueDelegationCapability } from '../orchestrator/delegation-capability.js';
import { runnerAuthHeaders } from '../utils/runner-auth.js';
import { readNodePolicy } from '../orchestrator/execution-policy.js';
import { discardUncertainSession } from '../routes/sessions.js';
import type { PgTaskStore } from './task-store.js';
import type { AgentRegistry } from '../orchestrator/agent-registry.js';
import type { SessionStore } from '../session/session-store.js';
import type { ScheduledTask } from '../types.js';

/** 系統任務擁有者的 userKey（排程器自動觸發時使用） */
const SCHEDULER_USER = 'scheduler';

// ── 並發控制 ────────────────────────────────────────────────────────────────

export class TaskScheduler {
  /** taskId → Cron job 實例 */
  private cronJobs = new Map<string, Cron>();
  /** 目前正在執行的任務數 */
  private runningCount = 0;
  /** 等待執行的任務佇列（超過並發上限時排隊） */
  private queue: Array<() => void> = [];

  constructor(
    private readonly taskStore: PgTaskStore,
    private readonly agentRegistry: AgentRegistry,
    private readonly sessionStore: SessionStore,
  ) {}

  // ── 生命週期 ────────────────────────────────────────────────────────────

  /** 啟動排程器：載入 DB 中所有 active cron 任務 */
  async start(): Promise<void> {
    const tasks = await this.taskStore.getDueTasks();
    let cronCount = 0;
    let onceCount = 0;

    for (const task of tasks) {
      if (task.scheduleType === 'cron' && task.scheduleCron) {
        this._registerCron(task);
        cronCount++;
      } else if (task.scheduleType === 'once' && task.runAt) {
        // once 任務：到期則立即觸發（重啟後補跑）
        const delay = task.runAt.getTime() - Date.now();
        if (delay <= 0) {
          this._enqueue(task);
        } else {
          setTimeout(() => this._enqueue(task), delay);
        }
        onceCount++;
      }
    }

    console.log(`[TaskScheduler] Started — ${cronCount} cron, ${onceCount} once`);
  }

  /** 停止所有 cron jobs */
  stop(): void {
    for (const job of this.cronJobs.values()) {
      job.stop();
    }
    this.cronJobs.clear();
    console.log('[TaskScheduler] Stopped');
  }

  // ── 任務生命週期管理 ────────────────────────────────────────────────────

  /** 新增任務後呼叫，立即啟動對應 cron 或設定 once 計時器 */
  scheduleTask(task: ScheduledTask): void {
    if (task.scheduleType === 'cron' && task.scheduleCron) {
      this._registerCron(task);
    } else if (task.scheduleType === 'once' && task.runAt) {
      const delay = task.runAt.getTime() - Date.now();
      if (delay <= 0) {
        this._enqueue(task);
      } else {
        setTimeout(() => this._enqueue(task), delay);
      }
    }
    // manual 類型不自動排程，需呼叫 triggerNow
  }

  /** 手動觸發任務（無論類型） */
  async triggerNow(taskId: string): Promise<string> {
    const task = await this.taskStore.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.status === 'cancelled') throw new Error('Task is cancelled');

    const run = await this.taskStore.createRun(taskId);
    this._executeRun(task, run.id).catch((err) => {
      console.error(`[TaskScheduler] triggerNow error task=${taskId}:`, err);
    });
    return run.id;
  }

  /** 移除 cron job（刪除或暫停任務時呼叫） */
  unscheduleTask(taskId: string): void {
    const job = this.cronJobs.get(taskId);
    if (job) {
      job.stop();
      this.cronJobs.delete(taskId);
    }
  }

  // ── 內部：cron 註冊 ──────────────────────────────────────────────────────

  private _registerCron(task: ScheduledTask): void {
    // 若已存在則先停止
    this.unscheduleTask(task.id);

    try {
      const job = new Cron(task.scheduleCron!, { protect: true }, async () => {
        await this._enqueue(task);
      });
      this.cronJobs.set(task.id, job);
      console.log(`[TaskScheduler] Registered cron task=${task.id} (${task.scheduleCron})`);
    } catch (err) {
      console.error(`[TaskScheduler] Invalid cron "${task.scheduleCron}" for task=${task.id}:`, err);
    }
  }

  // ── 內部：佇列與並發控制 ─────────────────────────────────────────────────

  private async _enqueue(task: ScheduledTask): Promise<void> {
    if (this.runningCount < SCHEDULER_MAX_CONCURRENT) {
      this.runningCount++;
      await this._runTask(task).finally(() => {
        this.runningCount--;
        this._drainQueue();
      });
    } else {
      // 排入佇列，等待空位
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
      this.runningCount++;
      await this._runTask(task).finally(() => {
        this.runningCount--;
        this._drainQueue();
      });
    }
  }

  private _drainQueue(): void {
    const next = this.queue.shift();
    if (next) next();
  }

  // ── 內部：任務執行 ────────────────────────────────────────────────────────

  private async _runTask(task: ScheduledTask): Promise<void> {
    const run = await this.taskStore.createRun(task.id);
    await this._executeRun(task, run.id);
  }

  private async _executeRun(
    task: ScheduledTask,
    runId: string,
    retryCount = 0,
  ): Promise<void> {
    const agentDef = this.agentRegistry.get(task.agentId);
    if (!agentDef?.endpoint) {
      await this.taskStore.updateRun(runId, {
        status: 'failed',
        error: `Agent "${task.agentId}" not found or has no endpoint`,
        finishedAt: new Date(),
      });
      return;
    }

    // 標記 running
    await this.taskStore.updateRun(runId, {
      status: 'running',
      retryCount,
      startedAt: new Date(),
    });

    let sessionId: string | undefined;
    try {
      // 1. 在 agent runner 建立 session
      // 使用任務擁有者的 userKey，並預先產生 sessionId（runner 必須帶此欄位）
      const newSessionId = crypto.randomBytes(12).toString('base64url');
      const ownerKey = task.ownerUserKey;
      const discard = () => discardUncertainSession(`${agentDef.endpoint}/sessions/${newSessionId}`, runnerAuthHeaders());
      const sessResp = await fetch(`${agentDef.endpoint}/sessions`, {
        method: 'POST',
        headers: runnerAuthHeaders({
          'Content-Type': 'application/json',
          'X-Forwarded-User': ownerKey,
        }),
        body: JSON.stringify({ sessionId: newSessionId, userId: ownerKey, mode: 'direct' }),
        signal: AbortSignal.timeout(readNodePolicy().connectTimeoutMs),
      }).catch(error => {
        // Timed out or lost: the Runner may still create it, and a retry uses a new ID.
        discard();
        throw error;
      });

      if (!sessResp.ok) {
        // The Runner refused (4xx) or failed (5xx); a 5xx may still have created it.
        if (sessResp.status >= 500) discard();
        throw new Error(`Create session failed: HTTP ${sessResp.status}`);
      }

      const sessData = (await sessResp.json()) as { sessionId?: string; id?: string };
      sessionId = sessData.sessionId ?? sessData.id ?? newSessionId;
      if (!sessionId) throw new Error('No sessionId returned from agent runner');

      await this.taskStore.updateRun(runId, { sessionId });

      // 也在 orchestration SessionStore 記錄（方便管理介面查詢）
      await this.sessionStore.create({
        sessionId,
        userId: ownerKey,
        agentId: task.agentId,
        agentEndpoint: agentDef.endpoint,
        mode: 'direct',
      });

      // 2. 送 prompt（使用 A2A 同步 endpoint，等待完成後取得結果）
      const timeout = task.timeoutSec > 0
        ? AbortSignal.timeout(task.timeoutSec * 1_000)
        : AbortSignal.timeout(300_000); // 預設 5 分鐘上限
      const delegationCapability = issueDelegationCapability({
        sessionId,
        agentId: task.agentId,
        userId: ownerKey,
      });

      const msgResp = await fetch(`${agentDef.endpoint}/sessions/${sessionId}/prompt`, {
        method: 'POST',
        headers: runnerAuthHeaders({
          'Content-Type': 'application/json',
          'X-Delegation-Capability': delegationCapability,
        }),
        body: JSON.stringify({ message: task.prompt }),
        signal: timeout,
      });

      if (!msgResp.ok) {
        throw new Error(`Send message failed: HTTP ${msgResp.status}`);
      }

      // 3. A2A 同步回應：直接解析 JSON { result, usage }
      const msgData = await msgResp.json() as { result?: string; error?: string; usage?: { inputTokens?: number; outputTokens?: number; totalCostUsd?: number } };
      if (msgData.error) throw new Error(msgData.error);

      const result = msgData.result ?? '';
      const inputTokens  = msgData.usage?.inputTokens;
      const outputTokens = msgData.usage?.outputTokens;
      const costUsd      = msgData.usage?.totalCostUsd;

      await this.taskStore.updateRun(runId, {
        status: 'done',
        result: result.slice(0, 2000),
        inputTokens,
        outputTokens,
        costUsd,
        finishedAt: new Date(),
      });

      // once 任務完成後標記為 done
      if (task.scheduleType === 'once') {
        await this.taskStore.updateTaskStatus(task.id, 'done');
        this.unscheduleTask(task.id);
      }

      eventLog.session('task_run_done', sessionId!, { taskId: task.id, runId });
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const isTimeout = err instanceof Error && err.name === 'TimeoutError';

      // 重試邏輯
      if (retryCount < task.maxRetry) {
        const delay = Math.min(30_000, 5_000 * Math.pow(2, retryCount)); // 指數退避
        console.warn(
          `[TaskScheduler] task=${task.id} run=${runId} failed, retry ${retryCount + 1}/${task.maxRetry} in ${delay}ms`,
        );
        setTimeout(() => {
          this._executeRun(task, runId, retryCount + 1).catch(console.error);
        }, delay);
        return;
      }

      await this.taskStore.updateRun(runId, {
        status: isTimeout ? 'timeout' : 'failed',
        error: errMsg,
        finishedAt: new Date(),
      });

      console.error(`[TaskScheduler] task=${task.id} run=${runId} failed: ${errMsg}`);
    }
  }

  /** 收集 SSE 串流，解析最終文字結果與 token 用量 */
}
