/**
 * /api/files  路由
 *
 * POST /api/files/upload          → 上傳檔案
 * GET  /api/files                 → 列出當前使用者的檔案
 * GET  /api/files/:id             → 下載檔案
 * GET  /api/files/:id/meta        → 取得檔案 metadata
 * DELETE /api/files/:id           → 刪除檔案
 * POST /api/files/:id/share       → 共享給指定 session
 */

import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { getUserId } from '../middleware/auth.js';
import { MAX_FILE_SIZE_BYTES } from '../config.js';
import type { FileService } from '../files/file-service.js';
import { FilePolicyError } from '../files/file-policy.js';

// multer 使用 memory storage（由 FileService 負責寫入）
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE_BYTES },
});

const ShareSchema = z.object({
  sessionId: z.string().min(1),
});

export function buildFilesRouter(fileService: FileService) {
  const router = Router();

  // 上傳檔案
  router.post('/upload', upload.single('file'), async (req, res) => {
    const userId = getUserId(req);
    if (!req.file) {
      return res.status(400).json({ error: 'No file provided' });
    }

    const isShared = req.body.isShared === 'true';
    const sessionId = typeof req.body.sessionId === 'string' ? req.body.sessionId : undefined;
    // Only orchestrators may mark a copy as owned by its delegated session.
    const sessionBound = Boolean(sessionId) && req.body.sessionBound === 'true'
      && ((req as any).auth?.roles ?? []).includes('service');

    try {
      const record = await fileService.saveFile({
        buffer: req.file.buffer,
        originalName: req.file.originalname,
        mimeType: req.file.mimetype,
        uploadedBy: userId,
        isShared,
        accessSessions: sessionId ? [sessionId] : undefined,
        sessionBound,
      });
      res.status(201).json(record);
    } catch (err: any) {
      if (err instanceof FilePolicyError) return res.status(415).json({ error: err.message, code: err.code });
      res.status(400).json({ error: err.message });
    }
  });

  // 列出使用者檔案
  router.get('/', (req, res) => {
    const userId = getUserId(req);
    res.json(fileService.listByUser(userId));
  });

  // 取得 metadata
  router.get('/:id/meta', (req, res) => {
    const userId = getUserId(req);
    const meta = fileService.getMetadata(req.params.id);
    if (!meta) return res.status(404).json({ error: 'File not found' });
    // 只允許上傳者或有存取權的使用者查看 metadata
    if (
      meta.uploadedBy !== userId &&
      !meta.isShared
    ) {
      return res.status(403).json({ error: 'Access denied' });
    }
    res.json(meta);
  });

  // 下載檔案
  router.get('/:id', async (req, res) => {
    const userId = getUserId(req);
    const sessionId = req.query.sessionId as string | undefined;

    try {
      const { buffer, record } = await fileService.readFile(
        req.params.id,
        userId,
        sessionId,
      );
      res.setHeader('Content-Type', record.mimeType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${encodeURIComponent(record.originalName)}"`,
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(buffer);
    } catch (err: any) {
      const status = err.message.includes('Access denied') ? 403 : 404;
      res.status(status).json({ error: err.message });
    }
  });

  // 共享給指定 session
  router.post('/:id/share', async (req, res) => {
    const userId = getUserId(req);
    const parsed = ShareSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.message });
    }

    try {
      await fileService.shareWithSession(req.params.id, userId, parsed.data.sessionId);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // 刪除檔案
  router.delete('/:id', async (req, res) => {
    const userId = getUserId(req);
    try {
      await fileService.deleteFile(req.params.id, userId);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  return router;
}
