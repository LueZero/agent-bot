/**
 * Workspace 檔案操作路由
 *
 *   GET    /sessions/:id/workspace
 *   GET    /sessions/:id/workspace/*
 *   DELETE /sessions/:id/workspace/*
 */

import express from 'express';
import fs from 'fs/promises';
import path from 'path';

import { SESSIONS_DIR } from '../config.js';
import { agentLog } from '../logger.js';
import { getSession } from '../session-manager.js';
import { SUBAGENT_STATE_DIR, userAgentDir } from '../workspace-layout.js';
import { isValidSessionId } from '../utils/session-id.js';

// ── 內部工具函式 ──────────────────────────────────────────────────────────────

async function listFilesRecursive(
  dir: string,
  prefix = '',
): Promise<{ rel: string; size: number; modifiedAt: number }[]> {
  const result: { rel: string; size: number; modifiedAt: number }[] = [];
  try {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      // Canonical Agent source links are context, not user-created artifacts.
      if (e.isSymbolicLink() || (!prefix && e.name === SUBAGENT_STATE_DIR)) {
        continue;
      } else if (e.isDirectory()) {
        result.push(...await listFilesRecursive(path.join(dir, e.name), rel));
      } else {
        const stat = await fs.stat(path.join(dir, e.name)).catch(() => null);
        result.push({ rel, size: stat?.size ?? 0, modifiedAt: stat?.mtimeMs ?? 0 });
      }
    }
  } catch { /* 目錄不存在，略過 */ }
  return result;
}

function isPathInside(parentDir: string, childPath: string): boolean {
  const rel = path.relative(parentDir, childPath);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

async function resolveWorkspaceFile(workspaceDir: string, relPath: string): Promise<string | null> {
  const lexicalPath = path.resolve(workspaceDir, relPath);
  if (!isPathInside(workspaceDir, lexicalPath) || lexicalPath === workspaceDir) return null;

  const [realWorkspaceDir, realPath] = await Promise.all([
    fs.realpath(workspaceDir).catch(() => null),
    fs.realpath(lexicalPath).catch(() => null),
  ]);
  if (!realWorkspaceDir || !realPath || !isPathInside(realWorkspaceDir, realPath)) return null;
  return lexicalPath;
}

async function resolveSessionWorkspaceDir(sessionId: string): Promise<string | null> {
  const entry = getSession(sessionId);
  if (entry) return userAgentDir(entry.storageUserId ?? entry.userId);
  if (!isValidSessionId(sessionId)) return null;

  const metaPath = path.join(SESSIONS_DIR, sessionId, `${sessionId}.meta.json`);
  try {
    const meta = JSON.parse(await fs.readFile(metaPath, 'utf8')) as { userId?: unknown; storageUserId?: string };
    return typeof meta.userId === 'string' && meta.userId
      ? userAgentDir(meta.storageUserId ?? meta.userId)
      : null;
  } catch {
    return null;
  }
}

// ── Router factory ────────────────────────────────────────────────────────────

export function createWorkspaceRouter(): express.Router {
  const router = express.Router();

  // GET /sessions/:id/workspace
  router.get('/sessions/:sessionId/workspace', async (req, res) => {
    const { sessionId } = req.params;
    const wsDir = await resolveSessionWorkspaceDir(sessionId);
    if (!wsDir) return res.status(404).json({ error: 'Session not found' });
    const files = await listFilesRecursive(wsDir);
    res.json(files.map(f => ({
      name: path.basename(f.rel),
      relativePath: f.rel,
      size: f.size,
      modifiedAt: f.modifiedAt,
    })));
  });

  // GET /sessions/:id/workspace/*
  router.get('/sessions/:sessionId/workspace/*', async (req, res) => {
    const { sessionId } = req.params;
    const relPath = (req.params as any)[0] as string ?? '';
    const resolvedWsDir = await resolveSessionWorkspaceDir(sessionId);
    if (!resolvedWsDir) return res.status(404).json({ error: 'Session not found' });
    const wsDir = path.resolve(resolvedWsDir);
    const absPath = await resolveWorkspaceFile(wsDir, relPath);
    if (!absPath) return res.status(403).json({ error: 'Access denied' });
    try {
      res.download(absPath, path.basename(absPath));
    } catch {
      res.status(404).json({ error: 'File not found' });
    }
  });

  // DELETE /sessions/:id/workspace/*
  router.delete('/sessions/:sessionId/workspace/*', async (req, res) => {
    const { sessionId } = req.params;
    const relPath = (req.params as any)[0] as string ?? '';
    const resolvedWsDir = await resolveSessionWorkspaceDir(sessionId);
    if (!resolvedWsDir) return res.status(404).json({ error: 'Session not found' });
    const wsDir = path.resolve(resolvedWsDir);
    const absPath = await resolveWorkspaceFile(wsDir, relPath);
    if (!absPath) return res.status(403).json({ error: 'Access denied' });
    try {
      const stat = await fs.lstat(absPath).catch(() => null);
      if (!stat) return res.status(404).json({ error: 'Not found' });
      if (stat.isSymbolicLink()) return res.status(403).json({ error: 'Agent source links cannot be deleted' });
      await fs.rm(absPath, { recursive: stat.isDirectory(), force: true });
      agentLog('INFO', sessionId, `workspace:delete ${relPath}`);
      res.json({ ok: true });
    } catch {
      res.status(404).json({ error: 'File not found' });
    }
  });

  return router;
}
