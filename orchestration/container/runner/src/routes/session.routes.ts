/**
 * Session 生命週期路由
 *
 *   POST   /sessions
 *   DELETE /sessions/:id
 *   POST   /sessions/:id/abort
 *   GET    /sessions/:id
 *   GET    /sessions/:id/messages
 *   GET    /agent/prompts
 */

import express from 'express';
import { waitForStop, ExecutionFailure } from '../utils/execution-policy.js';
import { resolveExecutionPolicy } from '../services/execution-policy.service.js';
import fs from 'fs/promises';
import path from 'path';
import { cleanupSessionResources } from '@earendil-works/pi-ai';

import { AGENT_ID, SESSIONS_DIR, WORKSPACE_BASE } from '../config.js';
import { storageProbe } from '../utils/storage-probe.js';
import { agentLog } from '../logger.js';
import {
  createSession, getSession, hasSession,
  deleteSession, sessionCount,
} from '../session-manager.js';
import { promptAborters, promptProcessingLock } from '../services/prompt-lock.service.js';
import { loadSessionHistory } from '../services/session-history.service.js';
import { isValidSessionId } from '../utils/session-id.js';
import { getPromptExecution, readPromptExecution, RUN_ID_PATTERN } from '../services/prompt-execution.service.js';

export function createSessionRouter(): express.Router {
  const router = express.Router();
  // A slow create can outlive the Orchestrator's connect timeout; its compensating
  // DELETE (or a retried POST) must wait for it, otherwise the session is recreated after deletion.
  const creating = new Map<string, Promise<unknown>>();
  const settled = (sessionId: string) => creating.get(sessionId)?.catch(() => undefined);
  // The compensating DELETE can also be handled before a delayed POST reaches this router
  // (two sockets, no ordering guarantee). Remember such IDs so the late POST cannot recreate them;
  // session IDs are never reused after deletion, so refusing them is safe.
  const deletedBeforeCreate = new Map<string, number>();
  const TOMBSTONE_MS = 10 * 60_000;
  const tombstoned = (sessionId: string) => {
    const at = deletedBeforeCreate.get(sessionId);
    if (at !== undefined && Date.now() - at > TOMBSTONE_MS) deletedBeforeCreate.delete(sessionId);
    return deletedBeforeCreate.has(sessionId);
  };
  const tombstone = (sessionId: string) => {
    const now = Date.now();
    for (const [id, at] of deletedBeforeCreate) if (now - at > TOMBSTONE_MS) deletedBeforeCreate.delete(id);
    deletedBeforeCreate.set(sessionId, now);
  };
  router.get('/runtime-policy', async (_req, res) => {
    try { res.json(await resolveExecutionPolicy()); }
    catch (error) {
      agentLog('ERROR', '-', `policy:unavailable ${error}`);
      res.status(503).json({ error: String(error), code: error instanceof ExecutionFailure ? error.code : 'POLICY_UNAVAILABLE' });
    }
  });

  // GET /health
  const storageHealthy = storageProbe([SESSIONS_DIR, WORKSPACE_BASE]);
  router.get('/health', async (_req, res) => {
    // Session history and workspaces must be writable, otherwise every prompt would fail after admission.
    if (!await storageHealthy()) {
      return res.status(503).json({ ok: false, code: 'STORAGE_UNAVAILABLE', agentId: AGENT_ID });
    }
    res.json({ ok: true, agentId: AGENT_ID, sessions: sessionCount(), uptime: process.uptime() });
  });

  // POST /sessions
  router.post('/sessions', async (req, res) => {
    const {
      sessionId, userId = 'anonymous', mode = 'direct', parentSessionId, parentAgentId,
    } = req.body as {
      sessionId: string; userId?: string; mode?: 'direct' | 'delegated' | 'legacy';
      parentSessionId?: string; parentAgentId?: string;
    };
    if (!sessionId || !isValidSessionId(sessionId)) return res.status(400).json({ error: 'Valid sessionId required' });
    if (mode !== 'direct' && mode !== 'delegated' && mode !== 'legacy') {
      return res.status(400).json({ error: 'Invalid session mode' });
    }
    if (parentSessionId && !isValidSessionId(parentSessionId)) {
      return res.status(400).json({ error: 'Invalid parentSessionId' });
    }
    await settled(sessionId);
    if (tombstoned(sessionId)) {
      return res.status(409).json({ error: 'Session was deleted before it was created', code: 'SESSION_DELETED' });
    }
    if (hasSession(sessionId)) {
      const existing = getSession(sessionId)!;
      if (existing.userId !== userId || existing.mode !== mode
        || existing.parentSessionId !== parentSessionId || existing.parentAgentId !== parentAgentId) {
        return res.status(409).json({ error: 'Session identity or mode does not match', code: 'SESSION_IDENTITY_CONFLICT' });
      }
      return res.json({ sessionId, status: 'existing' });
    }
    const pending = createSession(sessionId, userId, { mode, parentSessionId, parentAgentId });
    creating.set(sessionId, pending);
    try {
      await pending;
      res.json({ sessionId, agentId: AGENT_ID, status: 'created' });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    } finally {
      if (creating.get(sessionId) === pending) creating.delete(sessionId);
    }
  });

  // DELETE /sessions/:id
  router.delete('/sessions/:sessionId', async (req, res) => {
    const { sessionId } = req.params;
    if (!isValidSessionId(sessionId)) return res.status(400).json({ error: 'Invalid session ID' });
    await settled(sessionId);
    if (!hasSession(sessionId)) tombstone(sessionId);
    const execution = getPromptExecution(sessionId);
    const abortPrompt = promptAborters.get(sessionId);
    if (execution) {
      try {
        const stopped = await waitForStop(
          (async () => {
            await abortPrompt?.('session_deleted');
            await execution.done;
          })(),
          execution.record.policy.cancelGraceMs,
        );
        if (!stopped) return res.status(409).json({ error: 'Run has not stopped; retry deletion', code: 'STOP_UNCONFIRMED' });
      } catch (error) {
        agentLog('ERROR', sessionId, `session:delete abort failed ${error}`);
        return res.status(500).json({ error: 'Unable to stop active run', code: 'STOP_UNCONFIRMED' });
      }
    }
    try { cleanupSessionResources(sessionId); } catch { /* ignore */ }
    deleteSession(sessionId);
    // {SESSIONS_DIR}/{sessionId}/ 包含 JSONL、meta、subagent-runs、run session 目錄，一次清除
    await fs.rm(path.join(SESSIONS_DIR, sessionId), { recursive: true, force: true });
    agentLog('INFO', sessionId, 'session:delete');
    res.json({ ok: true });
  });

  // POST /sessions/:id/abort
  router.post('/sessions/:sessionId/abort', async (req, res) => {
    const { sessionId } = req.params;
    const entry = getSession(sessionId);
    if (!entry) return res.status(404).json({ error: 'Session not found' });

    const { reason = 'manual', runId } = req.body as { reason?: string; runId?: string };
    if (!runId || !RUN_ID_PATTERN.test(runId)) return res.status(400).json({ error: 'runId is required', code: 'RUN_ID_REQUIRED' });
    const execution = getPromptExecution(sessionId);
    if (!execution || execution.record.runId !== runId) {
      return res.json({ ok: true, stopped: true, sessionId, runId, reason: 'Run is no longer active' });
    }
    try {
      agentLog('WARN', sessionId, `prompt:abort requested reason=${reason}`);
      const abortPrompt = promptAborters.get(sessionId);
      if (!abortPrompt) return res.status(409).json({ error: 'Run cancellation is not ready', code: 'STOP_UNCONFIRMED' });
      const stopped = await waitForStop(abortPrompt(reason).then(() => execution.done), execution.record.policy.cancelGraceMs);
      res.status(stopped ? 200 : 202).json({ ok: stopped, stopped, sessionId, runId, reason });
    } catch (err: any) {
      agentLog('ERROR', sessionId, `prompt:abort failed ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/sessions/:sessionId/runs/:runId', async (req, res) => {
    if (!RUN_ID_PATTERN.test(req.params.runId)) return res.status(400).json({ error: 'Invalid runId' });
    try {
      res.json(await readPromptExecution(req.params.sessionId, req.params.runId));
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      if (!missing) agentLog('ERROR', req.params.sessionId, `run:read_failed ${error}`);
      res.status(missing ? 404 : 500).json({ error: missing ? 'Run not found' : 'Unable to read run state' });
    }
  });

  // GET /sessions/:id
  router.get('/sessions/:sessionId', (req, res) => {
    const { sessionId } = req.params;
    const entry = getSession(sessionId);
    if (!entry) return res.status(404).json({ error: 'Session not found' });
    res.json({
      sessionId,
      agentId: AGENT_ID,
      userId: entry.userId,
      createdAt: entry.createdAt,
      lastUsedAt: entry.lastUsedAt,
      // 前台可依此判斷是否正在處理中（前景 subagent 運行時也會持續為 true）
      busy: promptProcessingLock.has(sessionId),
      runId: getPromptExecution(sessionId)?.record.runId,
    });
  });

  // GET /sessions/:id/messages
  router.get('/sessions/:sessionId/messages', async (req, res) => {
    const { sessionId } = req.params;
    try {
      return res.json(await loadSessionHistory(sessionId));
    } catch (err: any) {
      agentLog('ERROR', sessionId, `session:history failed ${err.message}`);
      return res.status(500).json({ error: 'Unable to read session history' });
    }
  });

  // GET /agent/prompts — 列出 AGENT_DIR/prompts/*.md 提示詞模板
  router.get('/agent/prompts', async (_req, res) => {
    const agentDir: string = (res.locals as any).agentDir ?? '/agent-config';

    async function parseMd(filePath: string): Promise<{ description?: string; argumentHint?: string }> {
      try {
        const raw = await fs.readFile(filePath, 'utf-8');
        let description: string | undefined;
        let argumentHint: string | undefined;
        const fmMatch = raw.match(/^---\s*\n([\s\S]*?)\n---/);
        if (fmMatch) {
          const fm = fmMatch[1];
          description  = fm.match(/^description:\s*(.+)$/m)?.[1]?.trim();
          argumentHint = fm.match(/^argument-hint:\s*(.+)$/m)?.[1]?.trim()
                      ?? fm.match(/^argumentHint:\s*(.+)$/m)?.[1]?.trim();
        }
        if (!description) {
          const body = raw.replace(/^---[\s\S]*?---\s*\n/, '');
          description = body.split('\n').find(l => l.trim())?.replace(/^#+\s*/, '').trim();
        }
        return { description, argumentHint };
      } catch {
        return {};
      }
    }

    const promptsDir = path.join(agentDir, 'prompts');
    try {
      const files = await fs.readdir(promptsDir);
      const templates = await Promise.all(
        files.filter(f => f.endsWith('.md')).map(async file => {
          const name = file.replace(/\.md$/, '');
          const meta = await parseMd(path.join(promptsDir, file));
          return { source: 'prompt' as const, name, ...meta };
        })
      );
      res.json(templates);
    } catch {
      res.json([]);
    }
  });

  // GET /agent/skills — 列出 AGENT_DIR/skills/*/SKILL.md 技能清單
  router.get('/agent/skills', async (_req, res) => {
    const agentDir: string = (res.locals as any).agentDir ?? '/agent-config';

    async function parseMd(filePath: string): Promise<{ description?: string; argumentHint?: string }> {
      try {
        const raw = await fs.readFile(filePath, 'utf-8');
        let description: string | undefined;
        let argumentHint: string | undefined;
        const fmMatch = raw.match(/^---\s*\n([\s\S]*?)\n---/);
        if (fmMatch) {
          const fm = fmMatch[1];
          description  = fm.match(/^description:\s*(.+)$/m)?.[1]?.trim();
          argumentHint = fm.match(/^argument-hint:\s*(.+)$/m)?.[1]?.trim()
                      ?? fm.match(/^argumentHint:\s*(.+)$/m)?.[1]?.trim();
        }
        if (!description) {
          const body = raw.replace(/^---[\s\S]*?---\s*\n/, '');
          description = body.split('\n').find(l => l.trim())?.replace(/^#+\s*/, '').trim();
        }
        return { description, argumentHint };
      } catch {
        return {};
      }
    }

    const skillsDir = path.join(agentDir, 'skills');
    try {
      const entries = await fs.readdir(skillsDir, { withFileTypes: true });
      type SkillItem = { source: 'skill'; name: string; description?: string; argumentHint?: string };
      const raw = await Promise.all(
        entries.filter(e => e.isDirectory()).map(async entry => {
          const skillMd = path.join(skillsDir, entry.name, 'SKILL.md');
          try {
            await fs.access(skillMd);
            const meta = await parseMd(skillMd);
            return { source: 'skill' as const, name: entry.name, ...meta } satisfies SkillItem;
          } catch {
            return null;
          }
        })
      );
      res.json(raw.filter((s): s is SkillItem => s !== null));
    } catch {
      res.json([]);
    }
  });

  return router;
}
