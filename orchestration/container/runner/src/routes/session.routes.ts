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
import fs from 'fs/promises';
import path from 'path';
import { SessionManager as JsonlSessionManager } from '@earendil-works/pi-coding-agent';
import { cleanupSessionResources } from '@earendil-works/pi-ai';

import { AGENT_ID, SESSIONS_DIR } from '../config.js';
import { agentLog } from '../logger.js';
import {
  createSession, getOrRestoreSession, getSession, hasSession,
  deleteSession, sessionCount,
} from '../session-manager.js';
import { promptAborters, promptProcessingLock } from '../services/prompt-lock.service.js';
import { extractText } from '../utils/content.js';

export function createSessionRouter(): express.Router {
  const router = express.Router();

  // GET /health
  router.get('/health', (_req, res) => {
    res.json({ ok: true, agentId: AGENT_ID, sessions: sessionCount(), uptime: process.uptime() });
  });

  // POST /sessions
  router.post('/sessions', async (req, res) => {
    const { sessionId, userId = 'anonymous' } = req.body as { sessionId: string; userId?: string };
    if (!sessionId) return res.status(400).json({ error: 'sessionId required' });
    if (hasSession(sessionId)) return res.json({ sessionId, status: 'existing' });
    try {
      await createSession(sessionId, userId);
      res.json({ sessionId, agentId: AGENT_ID, status: 'created' });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // DELETE /sessions/:id
  router.delete('/sessions/:sessionId', async (req, res) => {
    const { sessionId } = req.params;
    const abortPrompt = promptAborters.get(sessionId);
    if (abortPrompt) await abortPrompt().catch(() => {});
    try { cleanupSessionResources(sessionId); } catch { /* ignore */ }
    deleteSession(sessionId);
    // {SESSIONS_DIR}/{sessionId}/ 包含 JSONL、meta、subagent-artifacts、run session 目錄，一次清除
    await fs.rm(path.join(SESSIONS_DIR, sessionId), { recursive: true, force: true });
    agentLog('INFO', sessionId, 'session:delete');
    res.json({ ok: true });
  });

  // POST /sessions/:id/abort
  router.post('/sessions/:sessionId/abort', async (req, res) => {
    const { sessionId } = req.params;
    const entry = getSession(sessionId);
    if (!entry) return res.status(404).json({ error: 'Session not found' });

    const reason = (req.body as { reason?: string } | undefined)?.reason ?? 'manual';
    try {
      agentLog('WARN', sessionId, `prompt:abort requested reason=${reason}`);
      const abortPrompt = promptAborters.get(sessionId);
      if (abortPrompt) await abortPrompt(reason);
      else await entry.session.abort();
      promptProcessingLock.delete(sessionId);
      res.json({ ok: true, sessionId, reason });
    } catch (err: any) {
      agentLog('ERROR', sessionId, `prompt:abort failed ${err.message}`);
      res.status(500).json({ error: err.message });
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
    });
  });

  // GET /sessions/:id/messages
  router.get('/sessions/:sessionId/messages', async (req, res) => {
    const { sessionId } = req.params;
    const sessionFile = path.join(SESSIONS_DIR, sessionId, `${sessionId}.jsonl`);
    try { await fs.access(sessionFile); } catch { return res.json([]); }
    try {
      const sm = JsonlSessionManager.open(sessionFile);
      const entries = (sm.getEntries() as any[])
        .filter(e => e.type === 'message' && (e.message?.role === 'user' || e.message?.role === 'assistant'));
      return res.json(entries.map((e, i) => ({
        id: `${sessionId}-${i}`,
        role: e.message.role as 'user' | 'assistant',
        content: extractText(e.message.content),
        timestamp: e.timestamp ?? new Date(0).toISOString(),
        sessionId,
      })).filter(m => m.content.trim() !== ''));
    } catch {
      return res.json([]);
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
