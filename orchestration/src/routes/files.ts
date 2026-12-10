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
import { singleFileUpload } from '../utils/upload.js';
import { z } from 'zod';
import { getUserId } from '../middleware/auth.js';
import { MAX_FILE_SIZE_BYTES } from '../config.js';
import type { FileService } from '../files/file-service.js';
import { FilePolicyError } from '../files/file-policy.js';
import { StorageError } from '../files/shared-storage.js';

const upload = singleFileUpload(MAX_FILE_SIZE_BYTES);

const ShareSchema = z.object({
  sessionId: z.string().min(1),
});

export function buildFilesRouter(fileService: FileService) {
  const router = Router();

  router.post('/:id/tool-download', async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    try {
      const result = await fileService.downloads.issueForTool(getUserId(req), req.params.id, req.body?.grant);
      return res.json({ url: result.url });
    } catch (error) {
      if (error instanceof StorageError || error instanceof FilePolicyError)
        return res.status(error instanceof StorageError ? error.status : 415).json({ code: error.code, error: error.message });
      return next(error);
    }
  });

  // 上傳檔案
  router.post('/upload', upload, async (req, res) => {
    const userId = getUserId(req);
    if (!req.file) {
      return res.status(400).json({ error: 'No file provided' });
    }

    const isShared = req.body.isShared === 'true';
    const sessionId = typeof req.body.sessionId === 'string' ? req.body.sessionId : undefined;

    try {
      const record = await fileService.saveFile({
        buffer: req.file.buffer,
        originalName: req.file.originalname,
        relativePath: typeof req.body.relativePath === 'string' ? req.body.relativePath : undefined,
        overwrite: req.body.overwrite === 'true',
        mimeType: req.file.mimetype,
        uploadedBy: userId,
        isShared,
        accessSessions: sessionId ? [sessionId] : undefined,
      });
      res.status(201).json(record);
    } catch (err: any) {
      if (err instanceof FilePolicyError) return res.status(415).json({ error: err.message, code: err.code });
      if (err instanceof StorageError) return res.status(err.status).json({ error: err.message, code: err.code });
      res.status(400).json({ error: err.message });
    }
  });

  // 列出使用者檔案
  router.get('/', async (req, res) => {
    const userId = getUserId(req);
    try { res.json(await fileService.listByUser(userId)); }
    catch (err: any) { res.status(err.status ?? 503).json({ error: err.message, code: err.code }); }
  });

  router.post('/directories', async (req, res) => {
    try { await fileService.createDirectory(req.body.relativePath, getUserId(req)); res.status(201).json({ ok: true }); }
    catch (err: any) { res.status(err.status ?? 400).json({ error: err.message, code: err.code }); }
  });
  router.get('/directory', async (req, res) => {
    try { res.json({ entries: await fileService.listDirectory(String(req.query.path ?? ''), getUserId(req)) }); }
    catch (err: any) { res.status(err.status ?? 400).json({ error: err.message, code: err.code }); }
  });
  router.post('/move', async (req, res) => {
    try { await fileService.movePath(req.body.source, req.body.destination, getUserId(req)); res.json({ ok: true }); }
    catch (err: any) { res.status(err.status ?? 400).json({ error: err.message, code: err.code }); }
  });

  router.delete('/path/*', async (req, res) => {
    try { await fileService.deletePath((req.params as any)[0], getUserId(req), req.query.recursive === 'true'); res.json({ ok: true }); }
    catch (err: any) { res.status(err.status ?? 404).json({ error: err.message, code: err.code }); }
  });
  router.get('/path/*', async (req, res) => {
    const userId = getUserId(req);
    try {
      const record = await fileService.describePath((req.params as any)[0], userId);
      const { buffer } = await fileService.readFile(record.fileId, userId);
      res.setHeader('Content-Type', record.mimeType);
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(record.originalName)}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(buffer);
    } catch (err: any) { res.status(err.status ?? 404).json({ error: err.message, code: err.code }); }
  });

  router.patch('/:id', async (req, res) => {
    try { res.json(await fileService.renameFile(req.params.id, req.body.relativePath, getUserId(req))); }
    catch (err: any) { res.status(err.status ?? 400).json({ error: err.message, code: err.code }); }
  });

  // 取得 metadata
  router.get('/:id/meta', async (req, res) => {
    const userId = getUserId(req);
    const meta = await fileService.getMetadata(req.params.id, userId).catch(() => undefined);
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
      const status = err instanceof StorageError ? err.status : err instanceof FilePolicyError ? 415 : 404;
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
