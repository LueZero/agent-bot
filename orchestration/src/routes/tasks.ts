/**
 * /api/tasks  路由
 *
 * GET    /api/tasks                    列出當前使用者的任務（admin 可看全部）
 * POST   /api/tasks                    建立新任務（需有 can_schedule 權限）
 * GET    /api/tasks/:id                取得任務詳情
 * PATCH  /api/tasks/:id/status         更新任務狀態（paused / active / cancelled）
 * DELETE /api/tasks/:id                刪除任務
 * POST   /api/tasks/:id/trigger        立即觸發（手動執行）
 * GET    /api/tasks/:id/runs           取得執行記錄
 * GET    /api/tasks/:id/runs/:runId    取得單筆執行記錄
 *
 * 存取控制：
 *  - 建立任務：需 member_group_agent_perm.can_schedule = true（或 admin）
 *  - 查詢/修改：只能操作自己的任務（admin 可操作所有）
 */

import { Router } from 'express';
import { z } from 'zod';
import { getUserId, isAdmin } from '../middleware/auth.js';
import type { PgTaskStore } from '../scheduler/task-store.js';
import type { TaskScheduler } from '../scheduler/task-scheduler.js';

// ── 驗證 Schema ──────────────────────────────────────────────────────────────

const CreateTaskSchema = z.object({
  agentId: z.string().min(1),
  agentFolder: z.string().optional(),  // 選填；空白時自動以 agentId 代入
  prompt: z.string().min(1),
  scheduleType: z.enum(['cron', 'once', 'manual']),
  scheduleCron: z.string().optional(),
  runAt: z.string().datetime().optional(),
  maxRetry: z.number().int().min(0).max(10).optional(),
  timeoutSec: z.number().int().min(0).max(3600).optional(),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.unknown()).optional(),
}).refine(
  (d) => {
    if (d.scheduleType === 'cron') return !!d.scheduleCron;
    if (d.scheduleType === 'once') return !!d.runAt;
    return true;
  },
  { message: 'scheduleType=cron 需填 scheduleCron；scheduleType=once 需填 runAt' },
);

const UpdateStatusSchema = z.object({
  status: z.enum(['active', 'paused', 'cancelled']),
});

// ── Router Builder ────────────────────────────────────────────────────────────

export function buildTasksRouter(
  taskStore: PgTaskStore,
  scheduler: TaskScheduler,
) {
  const router = Router();

  // ── GET /api/tasks ─────────────────────────────────────────────────────────
  router.get('/', async (req, res) => {
    const userKey = getUserId(req);
    const admin = isAdmin(req);
    const { agentFolder } = req.query as { agentFolder?: string };

    try {
      const tasks = await taskStore.listTasks(userKey, admin, agentFolder);
      return res.json(tasks);
    } catch (err: any) {
      console.error('[Tasks] listTasks error:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // ── POST /api/tasks ────────────────────────────────────────────────────────
  router.post('/', async (req, res) => {
    const userKey = getUserId(req);
    const admin = isAdmin(req);

    const parsed = CreateTaskSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.message });
    }

    const dto = parsed.data;
    // agentFolder 未填時以 agentId 代入
    const folder = dto.agentFolder || dto.agentId;

    // 存取控制：非 admin 需檢查 can_schedule 權限
    if (!admin) {
      const allowed = await taskStore.canUserSchedule(userKey, folder);
      if (!allowed) {
        return res.status(403).json({
          error: `No schedule permission for agent folder "${folder}"`,
        });
      }
    }

    try {
      const task = await taskStore.createTask(userKey, { ...dto, agentFolder: folder });
      // 啟動排程
      scheduler.scheduleTask(task);
      return res.status(201).json(task);
    } catch (err: any) {
      console.error('[Tasks] createTask error:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // ── GET /api/tasks/:id ────────────────────────────────────────────────────
  router.get('/:id', async (req, res) => {
    const userKey = getUserId(req);
    const admin = isAdmin(req);

    try {
      const task = await taskStore.getTask(req.params.id);
      if (!task) return res.status(404).json({ error: 'Task not found' });
      if (!admin && task.ownerUserKey !== userKey) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      return res.json(task);
    } catch (err: any) {
      console.error('[Tasks] getTask error:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // ── PATCH /api/tasks/:id/status ───────────────────────────────────────────
  router.patch('/:id/status', async (req, res) => {
    const userKey = getUserId(req);
    const admin = isAdmin(req);

    const parsed = UpdateStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.message });
    }

    try {
      const task = await taskStore.getTask(req.params.id);
      if (!task) return res.status(404).json({ error: 'Task not found' });
      if (!admin && task.ownerUserKey !== userKey) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      await taskStore.updateTaskStatus(task.id, parsed.data.status);

      // 依狀態更新 cron job
      if (parsed.data.status === 'cancelled' || parsed.data.status === 'paused') {
        scheduler.unscheduleTask(task.id);
      } else if (parsed.data.status === 'active') {
        scheduler.scheduleTask({ ...task, status: 'active' });
      }

      return res.json({ ok: true });
    } catch (err: any) {
      console.error('[Tasks] updateStatus error:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // ── DELETE /api/tasks/:id ─────────────────────────────────────────────────
  router.delete('/:id', async (req, res) => {
    const userKey = getUserId(req);
    const admin = isAdmin(req);

    try {
      scheduler.unscheduleTask(req.params.id);
      const deleted = await taskStore.deleteTask(req.params.id, userKey, admin);
      if (!deleted) return res.status(404).json({ error: 'Task not found or forbidden' });
      return res.json({ ok: true });
    } catch (err: any) {
      console.error('[Tasks] deleteTask error:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // ── POST /api/tasks/:id/trigger ────────────────────────────────────────────
  router.post('/:id/trigger', async (req, res) => {
    const userKey = getUserId(req);
    const admin = isAdmin(req);

    try {
      const task = await taskStore.getTask(req.params.id);
      if (!task) return res.status(404).json({ error: 'Task not found' });
      if (!admin && task.ownerUserKey !== userKey) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const runId = await scheduler.triggerNow(req.params.id);
      return res.json({ runId });
    } catch (err: any) {
      console.error('[Tasks] trigger error:', err);
      return res.status(400).json({ error: err.message });
    }
  });

  // ── GET /api/tasks/:id/runs ────────────────────────────────────────────────
  router.get('/:id/runs', async (req, res) => {
    const userKey = getUserId(req);
    const admin = isAdmin(req);

    try {
      const task = await taskStore.getTask(req.params.id);
      if (!task) return res.status(404).json({ error: 'Task not found' });
      if (!admin && task.ownerUserKey !== userKey) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const limit = Math.min(parseInt(String(req.query.limit ?? '20'), 10), 100);
      const runs = await taskStore.listRuns(req.params.id, limit);
      return res.json(runs);
    } catch (err: any) {
      console.error('[Tasks] listRuns error:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // ── GET /api/tasks/:id/runs/:runId ─────────────────────────────────────────
  router.get('/:id/runs/:runId', async (req, res) => {
    const userKey = getUserId(req);
    const admin = isAdmin(req);

    try {
      const task = await taskStore.getTask(req.params.id);
      if (!task) return res.status(404).json({ error: 'Task not found' });
      if (!admin && task.ownerUserKey !== userKey) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const run = await taskStore.getRun(req.params.runId);
      if (!run || run.taskId !== req.params.id) {
        return res.status(404).json({ error: 'Run not found' });
      }
      return res.json(run);
    } catch (err: any) {
      console.error('[Tasks] getRun error:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // ── GET /api/tasks/schedulable-folders（查詢可排程的 agent folder 清單）──────
  router.get('/me/schedulable-folders', async (req, res) => {
    const userKey = getUserId(req);
    try {
      const folders = await taskStore.getSchedulableFolders(userKey);
      return res.json(folders);
    } catch (err: any) {
      console.error('[Tasks] getSchedulableFolders error:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  return router;
}
