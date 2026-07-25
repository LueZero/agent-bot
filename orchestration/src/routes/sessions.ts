/**
 * /api/sessions  路由
 *
 * POST /api/sessions              建立新 session（代理到 agent endpoint）
 * GET  /api/sessions              列出使用者的所有 session
 * GET  /api/sessions/:id          取得 session 詳細
 * DELETE /api/sessions/:id        封存 session
 */

import { Router } from 'express';
import { z } from 'zod';
import multer from 'multer';
import fetch from 'node-fetch';
import { getUserId } from '../middleware/auth.js';
import { A2A_SHARED_SECRET, PORT, ORCHESTRATOR_BASE_URL, MAX_FILE_SIZE_BYTES } from '../config.js';
import { eventLog } from '../logger.js';
import type { SessionStore } from '../session/session-store.js';
import type { FileService } from '../files/file-service.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_SIZE_BYTES } });

/** session 所有權檢查：userid 不存在 = 將被 init() 就路過濰的舊 session，拒絕存取（不再用 undefined=allow 遏輯） */
function sessionBelongsTo(sessionUserId: string | undefined, requestUserId: string): boolean {
  if (!sessionUserId) return false; // 無 userId 的 session 不應存在（init 會过濰）
  return sessionUserId === requestUserId;
}
import type { AgentRegistry } from '../orchestrator/agent-registry.js';

function getRequestedSession(sessionStore: SessionStore, sessionId: string, agentId?: string) {
  return agentId ? sessionStore.getByAgent(sessionId, agentId) : sessionStore.get(sessionId);
}

function getRemoteAgentId(req: import('express').Request, agentId: string): string {
  const agentRegistry = (req.app as any)._agentRegistry as AgentRegistry | undefined;
  return agentRegistry?.get(agentId)?.remoteAgentId ?? agentId;
}

const CreateSessionSchema = z.object({
  agentId: z.string().min(1),
  sessionId: z.string().optional(), // 跨主機時可由呼叫方指定（統一 ID）
});

export function buildSessionsRouter(sessionStore: SessionStore, fileService?: FileService) {
  const router = Router();

  // 建立新 session
  router.post('/', async (req, res) => {
    const userId = getUserId(req);
    const parsed = CreateSessionSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.message });
    }

    const { agentId } = parsed.data;
    const agentRegistry = (req.app as any)._agentRegistry as AgentRegistry | undefined;
    const agentDef = agentRegistry?.get(agentId);

    if (!agentDef) {
      return res.status(404).json({ error: `Agent "${agentId}" not found` });
    }

    // 若有遠端 Orchestrator（且不是指向自己，避免迴圈）
    const isSelf = (url: string) => {
      try {
        const u = new URL(url);
        const selfPort = new URL(ORCHESTRATOR_BASE_URL).port || String(PORT);
        return (u.hostname === 'localhost' || u.hostname === '127.0.0.1') && u.port === selfPort;
      } catch { return false; }
    };
    if (agentDef.remoteOrchestrator && !isSelf(agentDef.remoteOrchestrator)) {
      try {
        const remoteAgentId = agentDef.remoteAgentId ?? agentId;
        // Pi 先建立 session（取得 sessionId），再帶給 ODT 使用（統一 ID）
        const session = await sessionStore.create({ userId, agentId, remoteOrchestrator: agentDef.remoteOrchestrator });
        const remoteResp = await fetch(`${agentDef.remoteOrchestrator}/api/sessions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-A2A-Secret': A2A_SHARED_SECRET,
            'X-Forwarded-User': userId,
          },
          body: JSON.stringify({ agentId: remoteAgentId, sessionId: session.sessionId }),
          signal: AbortSignal.timeout(10_000),
        });

        if (!remoteResp.ok) {
          await sessionStore.delete(session.sessionId);
          const errText = await remoteResp.text();
          return res.status(502).json({ error: `Remote worker error: ${errText}` });
        }

        eventLog.session('create', session.sessionId, { agent: agentId, user: userId, type: 'remote' });
        return res.status(201).json(session);
      } catch (err: any) {
        return res.status(502).json({ error: `Remote worker unreachable: ${err.message}` });
      }
    }

    // 若有本機 Agent HTTP Runner
    if (agentDef.endpoint) {
      let createdSessionId: string | undefined;
      try {
        // 先建立本地 session record（取得 sessionId）；跨主機時呼叫方帶入統一 ID
        const session = await sessionStore.create({
          sessionId: parsed.data.sessionId,  // 若呼叫方指定則沿用（跨主機統一 ID）
          userId,
          agentId,
          agentEndpoint: agentDef.endpoint,
        });
        createdSessionId = session.sessionId;


        // 在 agent runner 上建立對應的 session
        const agentResp = await fetch(`${agentDef.endpoint}/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: session.sessionId, userId }),
          signal: AbortSignal.timeout(10_000),
        });

        if (!agentResp.ok) {
          const errText = await agentResp.text();
          // 回滾本地 session
          await sessionStore.delete(session.sessionId);
          return res.status(502).json({ error: `Agent runner error: ${errText}` });
        }
        eventLog.session('create', session.sessionId, { agent: agentId, user: userId, type: 'local' });        return res.status(201).json(session);
      } catch (err: any) {
        // runner 無法連線：rollback Pi session
        if (createdSessionId) {
          try { await sessionStore.delete(createdSessionId); } catch { /* ignore */ }
        }
        return res.status(502).json({ error: `Agent unreachable: ${err.message}` });
      }
    }

    return res.status(400).json({ error: `Agent "${agentId}" has no endpoint configured` });
  });

  // 列出使用者的所有 session（回傳 id 以相容 web）
  router.get('/', (req, res) => {
    const userId = getUserId(req);
    const agentIdFilter = req.query.agentId as string | undefined;
    const records = sessionStore.listByUser(userId)
      .filter(r => r.status !== 'archived')
      .filter(r => !agentIdFilter || r.agentId === agentIdFilter);
    res.json(records.map(r => ({
      id: r.sessionId,
      sessionId: r.sessionId,
      userId: r.userId,
      agentId: r.agentId,
      createdAt: new Date(r.createdAt).toISOString(),
      lastActiveAt: new Date(r.lastActivityAt).toISOString(),
      isCurrent: r.status === 'active',
      status: r.status,
      turnCount: r.turnCount,
      tokenUsage: r.tokenUsage,
    })));
  });

  // 取得 session 詳細
  router.get('/:id', (req, res) => {
    const userId = getUserId(req);
    const session = sessionStore.get(req.params.id);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    res.json(session);
  });

  // 刪除 session（通知本機 runner 或遠端 orchestrator 清理，再從 index 移除）
  router.delete('/:id', async (req, res) => {
    const userId = getUserId(req);
    // 取得所有共用此 sessionId 的記錄（主記錄 + 委派建立的子記錄）
    const allRecords = sessionStore.getAllBySessionId(req.params.id);
    if (allRecords.length === 0 || !allRecords.some(r => sessionBelongsTo(r.userId, userId))) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // 通知各 runner 和遠端 orchestrator 清理（重複的 remoteOrchestrator URL 只呼叫一次）
    const notifiedRemotes = new Set<string>();
    for (const r of allRecords) {
      if (r.remoteOrchestrator && !notifiedRemotes.has(r.remoteOrchestrator)) {
        notifiedRemotes.add(r.remoteOrchestrator);
        try {
          const resp = await fetch(
            `${r.remoteOrchestrator}/api/sessions/${req.params.id}`,
            { method: 'DELETE', headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId }, signal: AbortSignal.timeout(8000) },
          );
          if (!resp.ok) console.warn(`[sessions] Remote DELETE returned ${resp.status} for ${req.params.id}`);
        } catch (e: any) {
          console.warn(`[sessions] Remote DELETE failed for ${req.params.id}:`, e.message);
        }
      }
      if (r.agentEndpoint) {
        fetch(`${r.agentEndpoint}/sessions/${req.params.id}`, { method: 'DELETE', signal: AbortSignal.timeout(5000) })
          .catch((e: any) => console.warn(`[sessions] Runner DELETE failed (${r.agentId}):`, e.message));
      }
    }

    eventLog.session('delete', req.params.id);
    await sessionStore.delete(req.params.id);
    res.json({ ok: true });
  });

  // ── REST 訊息介面（供 web ChatPage 使用）────────────────────────

  // 取得訊息歷史（從 agent runner 讀取，若不可用則回傳空陣列）
  // ?agentId= 可指定特定代理人（委派 session 每個代理人有各自的 JSONL）
  router.get('/:id/messages', async (req, res) => {
    const userId = getUserId(req);
    const sessionId = req.params.id;
    const requestAgentId = req.query.agentId as string | undefined;

    // 優先用精確記錄（agentId 指定時）；否則 fallback 到任一筆（主記錄）
    const session = getRequestedSession(sessionStore, sessionId, requestAgentId);

    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // 跨主機 session：轉發到遠端 Orchestrator（帶上 agentId）
    if (!session.agentEndpoint && session.remoteOrchestrator) {
      try {
        const qs = requestAgentId ? `?agentId=${encodeURIComponent(requestAgentId)}` : '';
        const r = await fetch(
          `${session.remoteOrchestrator}/api/sessions/${sessionId}/messages${qs}`,
          { headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId }, signal: AbortSignal.timeout(8_000) },
        );
        if (!r.ok) return res.json([]);
        const data = await r.json() as unknown;
        return res.json(Array.isArray(data) ? data : []);
      } catch {
        return res.json([]);
      }
    }

    const endpoint = session.agentEndpoint;
    if (!endpoint) return res.json([]);
    try {
      const r = await fetch(`${endpoint}/sessions/${sessionId}/messages`, { signal: AbortSignal.timeout(8_000) });
      if (!r.ok) return res.json([]);
      const data = await r.json() as unknown;
      return res.json(Array.isArray(data) ? data : []);
    } catch {
      return res.json([]);
    }
  });

  // 傳送訊息給代理人（非 SSE，同步等待）
  router.post('/:id/messages', async (req, res) => {
    const userId = getUserId(req);
    const session = sessionStore.get(req.params.id);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const content = (req.body as { content?: string }).content ?? '';
    if (!content) return res.status(400).json({ error: 'content required' });

    const endpoint = session.agentEndpoint;
    if (!endpoint) return res.status(503).json({ error: 'Agent endpoint not available' });

    try {
      const r = await fetch(`${endpoint}/sessions/${req.params.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-A2A-Secret': process.env.A2A_SHARED_SECRET ?? '' },
        body: JSON.stringify({ message: content, userId }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!r.ok) {
        const txt = await r.text();
        return res.status(502).json({ error: txt });
      }
      return res.json({ success: true });
    } catch (err: unknown) {
      return res.status(502).json({ error: err instanceof Error ? err.message : 'Agent unreachable' });
    }
  });

  // GET /api/sessions/:id/stats — 取得 session context 用量（proxy 到 agent runner）
  router.get('/:id/stats', async (req, res) => {
    const userId = getUserId(req);
    const agentId = req.query.agentId as string | undefined;
    const session = getRequestedSession(sessionStore, req.params.id, agentId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const emptyStats = {
      sessionId: req.params.id,
      contextUsage: null,
      contextBudget: null,
      activeContextActivity: null,
      lastPromptActivity: null,
    };

    if (session.remoteOrchestrator) {
      try {
        const r = await fetch(
          `${session.remoteOrchestrator}/api/sessions/${req.params.id}/stats`,
          { headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId }, signal: AbortSignal.timeout(8_000) },
        );
        if (!r.ok) return res.json(emptyStats);
        return res.json(await r.json());
      } catch {
        return res.json(emptyStats);
      }
    }

    const endpoint = session.agentEndpoint;
    if (!endpoint) return res.json(emptyStats);
    try {
      const r = await fetch(`${endpoint}/sessions/${req.params.id}/stats`, { signal: AbortSignal.timeout(8_000) });
      if (!r.ok) return res.json(emptyStats);
      return res.json(await r.json());
    } catch {
      return res.json(emptyStats);
    }
  });

  // ── Workspace 檔案列表 / 下載（代理到 agent runner）────────────────────────

  // GET /api/sessions/:id/workspace  — 列出工作區檔案清單
  router.get('/:id/workspace', async (req, res) => {
    const userId = getUserId(req);
    const agentId = req.query.agentId as string | undefined;
    const session = getRequestedSession(sessionStore, req.params.id, agentId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // 跨主機 session：remoteOrchestrator 優先（委派/直連皆有可能同時有 agentEndpoint）
    if (session.remoteOrchestrator) {
      try {
        const remoteAgentId = getRemoteAgentId(req, session.agentId);
        const r = await fetch(
          `${session.remoteOrchestrator}/api/sessions/${req.params.id}/workspace?agentId=${encodeURIComponent(remoteAgentId)}`,
          { headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId }, signal: AbortSignal.timeout(8_000) },
        );
        if (!r.ok) return res.json([]);
        const data = await r.json() as unknown;
        return res.json(Array.isArray(data) ? data : []);
      } catch {
        return res.json([]);
      }
    }

    const endpoint = session.agentEndpoint;
    if (!endpoint) return res.json([]);
    try {
      const r = await fetch(`${endpoint}/sessions/${req.params.id}/workspace`, { signal: AbortSignal.timeout(8_000) });
      if (!r.ok) return res.json([]);
      const data = await r.json() as unknown;
      return res.json(Array.isArray(data) ? data : []);
    } catch {
      return res.json([]);
    }
  });

  // GET /api/sessions/:id/workspace/*  — 下載工作區內單一檔案（pipe 串流）
  router.get('/:id/workspace/*', async (req, res) => {
    const userId = getUserId(req);
    const agentId = req.query.agentId as string | undefined;
    const session = getRequestedSession(sessionStore, req.params.id, agentId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const relPath = (req.params as any)[0] as string ?? '';

    // 跨主機 session：remoteOrchestrator 優先
    if (session.remoteOrchestrator) {
      // 只對「連線建立」設 15 s timeout（headers 到手後清除，不中斷大檔案傳輸）
      const ac = new AbortController();
      const connectTimer = setTimeout(() => ac.abort(), 15_000);
      try {
        const remoteAgentId = getRemoteAgentId(req, session.agentId);
        const r = await fetch(
          `${session.remoteOrchestrator}/api/sessions/${req.params.id}/workspace/${relPath}?agentId=${encodeURIComponent(remoteAgentId)}`,
          { headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId }, signal: ac.signal },
        );
        clearTimeout(connectTimer);
        if (!r.ok) return res.status(r.status).json({ error: 'File not found' });
        res.setHeader('Content-Type', r.headers.get('content-type') ?? 'application/octet-stream');
        const cd = r.headers.get('content-disposition');
        if (cd) res.setHeader('Content-Disposition', cd);
        (r.body as any)?.pipe(res) ?? res.end();
      } catch (err: unknown) {
        clearTimeout(connectTimer);
        res.status(502).json({ error: err instanceof Error ? err.message : 'Remote unreachable' });
      }
      return;
    }

    const endpoint = session.agentEndpoint;
    if (!endpoint) return res.status(503).json({ error: 'No agent endpoint' });
    // 只對「連線建立」設 15 s timeout（headers 到手後清除，不中斷大檔案傳輸）
    const ac = new AbortController();
    const connectTimer = setTimeout(() => ac.abort(), 15_000);
    try {
      const r = await fetch(`${endpoint}/sessions/${req.params.id}/workspace/${relPath}`, { signal: ac.signal });
      clearTimeout(connectTimer);
      if (!r.ok) return res.status(r.status).json({ error: 'File not found' });
      res.setHeader('Content-Type', r.headers.get('content-type') ?? 'application/octet-stream');
      const cd = r.headers.get('content-disposition');
      if (cd) res.setHeader('Content-Disposition', cd);
      (r.body as any)?.pipe(res) ?? res.end();
    } catch (err: unknown) {
      clearTimeout(connectTimer);
      res.status(502).json({ error: err instanceof Error ? err.message : 'Runner unreachable' });
    }
  });

  // ── Session-bound 檔案上傳（上傳到該 session 實際執行的主機）─────────────────────
  // POST /api/sessions/:id/files  — 本機 session 存 Pi，跨主機 session proxy 到遠端
  router.post('/:id/files', upload.single('file'), async (req, res) => {
    const userId = getUserId(req);
    const sessionId = req.params['id'] as string;
    const agentId = req.query.agentId as string | undefined;
    const session = getRequestedSession(sessionStore, sessionId, agentId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    if (!req.file) return res.status(400).json({ error: 'No file provided' });

    // 跨主機 session：直接 proxy 到遠端，回傳遠端的 fileId（前台以此 ID 附在訊息中）
    if (session.remoteOrchestrator) {
      try {
        const form = new FormData();
        form.append('file', new Blob([new Uint8Array(req.file.buffer)], { type: req.file.mimetype }), req.file.originalname);
        form.append('sessionId', sessionId);
        const r = await fetch(`${session.remoteOrchestrator}/api/files/upload`, {
          method: 'POST',
          headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId },
          body: form as any,
          signal: AbortSignal.timeout(60_000),
        });
        if (!r.ok) {
          const errText = await r.text();
          return res.status(502).json({ error: `Remote upload failed: ${errText}` });
        }
        const remoteRecord = await r.json() as { fileId: string; originalName: string; mimeType: string; sizeBytes: number };
        eventLog.file('upload', remoteRecord.fileId, { session: sessionId, location: 'remote', name: remoteRecord.originalName, size: remoteRecord.sizeBytes });
        return res.status(201).json(remoteRecord);
      } catch (err: any) {
        return res.status(502).json({ error: `Remote upload failed: ${err.message}` });
      }
    }

    // 本機 session：存到 Pi FileService
    if (!fileService) return res.status(503).json({ error: 'FileService not available' });
    try {
      const record = await fileService.saveFile({
        buffer: req.file.buffer,
        originalName: req.file.originalname,
        mimeType: req.file.mimetype,
        uploadedBy: userId,
        isShared: false,
        accessSessions: [sessionId],
      });
      eventLog.file('upload', record.fileId, { session: sessionId, location: 'local', name: record.originalName, size: record.sizeBytes });
      return res.status(201).json(record);
    } catch (err: any) {
      return res.status(400).json({ error: err.message });
    }
  });

  // GET /api/sessions/:id/files  — 回傳此 session 上傳的檔案清單
  // 跨主機 session proxy 到遠端；本機 session 直接查 FileService
  router.get('/:id/files', async (req, res) => {
    const userId = getUserId(req);
    const sessionId = req.params['id'] as string;
    const agentId = req.query.agentId as string | undefined;
    const session = getRequestedSession(sessionStore, sessionId, agentId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // 跨主機 session：proxy 到遠端 Orchestrator
    if (session.remoteOrchestrator) {
      try {
        const r = await fetch(
          `${session.remoteOrchestrator}/api/sessions/${sessionId}/files`,
          { headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId }, signal: AbortSignal.timeout(8_000) },
        );
        if (!r.ok) return res.json([]);
        const data = await r.json() as unknown;
        return res.json(Array.isArray(data) ? data : []);
      } catch {
        return res.json([]);
      }
    }

    // 本機 session：直接從 FileService 列出該 session 可存取的檔案
    if (!fileService) return res.json([]);
    return res.json(fileService.listForSession(userId, sessionId));
  });

  // GET /api/sessions/:id/files/:fileId  — session-bound 下載單一檔案
  // 跨主機 session proxy 到遠端；本機 session 直接用 FileService 讀取
  router.get('/:id/files/:fileId', async (req, res) => {
    const userId = getUserId(req);
    const { id: sessionId, fileId } = req.params as { id: string; fileId: string };
    const agentId = req.query.agentId as string | undefined;
    const session = getRequestedSession(sessionStore, sessionId, agentId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // 跨主機 session：proxy 到遠端 Orchestrator 下載
    // 只對「連線建立」設 15 s timeout（headers 到手後清除，不中斷大檔案傳輸）
    if (session.remoteOrchestrator) {
      const ac = new AbortController();
      const connectTimer = setTimeout(() => ac.abort(), 15_000);
      try {
        const r = await fetch(`${session.remoteOrchestrator}/api/files/${fileId}`, {
          headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId },
          signal: ac.signal,
        });
        clearTimeout(connectTimer);
        if (!r.ok) return res.status(r.status).json({ error: 'File not found' });
        res.setHeader('Content-Type', r.headers.get('content-type') ?? 'application/octet-stream');
        const cd = r.headers.get('content-disposition');
        if (cd) res.setHeader('Content-Disposition', cd);
        (r.body as any)?.pipe(res) ?? res.end();
      } catch (err: any) {
        clearTimeout(connectTimer);
        return res.status(502).json({ error: err.message });
      }
      return;
    }

    // 本機 session
    if (!fileService) return res.status(503).json({ error: 'FileService not available' });
    try {
      const { buffer, record } = await fileService.readFile(fileId, userId, sessionId);
      res.setHeader('Content-Type', record.mimeType);
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(record.originalName)}"`);
      res.send(Buffer.from(buffer));
    } catch (err: any) {
      res.status(404).json({ error: err.message });
    }
  });

  // DELETE /api/sessions/:id/files/:fileId  — session-bound 刪除
  // 本機 session → 刪 Pi FileService；跨主機 session → proxy 到遠端 Orchestrator
  router.delete('/:id/files/:fileId', async (req, res) => {
    const userId = getUserId(req);
    const { id: sessionId, fileId } = req.params as { id: string; fileId: string };
    const agentId = req.query.agentId as string | undefined;
    const session = getRequestedSession(sessionStore, sessionId, agentId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // 跨主機 session： proxy 刪除到遠端
    if (session.remoteOrchestrator) {
      try {
        const r = await fetch(`${session.remoteOrchestrator}/api/files/${fileId}`, {
          method: 'DELETE',
          headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId },
          signal: AbortSignal.timeout(8000),
        });
        if (!r.ok) {
          const txt = await r.text();
          return res.status(r.status).json({ error: txt });
        }
        eventLog.file('delete', fileId, { session: sessionId, location: 'remote' });
        return res.json({ ok: true });
      } catch (err: any) {
        return res.status(502).json({ error: `Remote delete failed: ${err.message}` });
      }
    }

    // 本機 session
    if (!fileService) return res.status(503).json({ error: 'FileService not available' });
    try {
      await fileService.deleteFile(fileId, userId);
      eventLog.file('delete', fileId, { session: sessionId, location: 'local' });
      return res.json({ ok: true });
    } catch (err: any) {
      return res.status(404).json({ error: err.message });
    }
  });

  // DELETE /api/sessions/:id/workspace/*  — 刪除工作區（AI 產出）內單一檔案
  // 支援 ?agentId= 路由到正確 runner；跨主機 session proxy 到遠端 Orchestrator
  router.delete('/:id/workspace/*', async (req, res) => {
    const userId = getUserId(req);
    const agentId = req.query.agentId as string | undefined;
    const session = getRequestedSession(sessionStore, req.params.id, agentId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const relPath = (req.params as any)[0] as string ?? '';

    // 跨主機 session：remoteOrchestrator 優先
    if (session.remoteOrchestrator) {
      try {
        const remoteAgentId = getRemoteAgentId(req, session.agentId);
        const r = await fetch(
          `${session.remoteOrchestrator}/api/sessions/${req.params.id}/workspace/${relPath}?agentId=${encodeURIComponent(remoteAgentId)}`,
          { method: 'DELETE', headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId }, signal: AbortSignal.timeout(8_000) },
        );
        if (!r.ok) return res.status(r.status).json({ error: 'Delete failed' });
        return res.json({ ok: true });
      } catch (err: any) {
        return res.status(502).json({ error: err.message });
      }
    }

    const endpoint = session.agentEndpoint;
    if (!endpoint) return res.status(503).json({ error: 'No agent endpoint' });
    try {
      const r = await fetch(
        `${endpoint}/sessions/${req.params.id}/workspace/${relPath}`,
        { method: 'DELETE', signal: AbortSignal.timeout(8_000) },
      );
      if (!r.ok) return res.status(r.status).json({ error: 'Delete failed' });
      return res.json({ ok: true });
    } catch (err: any) {
      return res.status(502).json({ error: err.message });
    }
  });

  return router;
}
