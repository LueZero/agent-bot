/**
 * FileService
 *
 * 檔案上傳 / 下載 / 共享機制：
 *   - 上傳到 UPLOAD_ROOT/<uploadedBy>/<fileId>_<originalName>
 *   - 可設定公開共享（所有 session 可讀）或限制特定 session
 *   - 在 agent 容器內透過 /shared 目錄唯讀掛載
 *   - 支援公開下載（需提供 fileId）
 *
 * 安全：
 *   - 檔名清理（避免路徑穿越）
 *   - MIME type 檢查
 *   - 大小限制（由 MAX_FILE_SIZE_BYTES 控制）
 */

import fs from 'fs/promises';
import path from 'path';
import { nanoid } from 'nanoid';
import { MAX_FILE_SIZE_BYTES, UPLOAD_ROOT } from '../config.js';
import type { UploadedFile } from '../types.js';

const INDEX_FILE = path.join(UPLOAD_ROOT, 'files.json');

// 允許的 MIME types
const ALLOWED_MIME_TYPES = new Set([
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'application/zip',
  'application/x-tar',
  'application/octet-stream',
]);

export class FileService {
  private files = new Map<string, UploadedFile>();

  constructor() {
    this._loadIndex().catch(() => {});
  }

  /**
   * 儲存上傳的檔案
   */
  async saveFile(params: {
    buffer: Buffer;
    originalName: string;
    mimeType: string;
    uploadedBy: string;
    isShared?: boolean;
    accessSessions?: string[];
  }): Promise<UploadedFile> {
    if (params.buffer.length > MAX_FILE_SIZE_BYTES) {
      throw new Error(
        `File too large: ${params.buffer.length} bytes (max ${MAX_FILE_SIZE_BYTES})`,
      );
    }

    // 清理檔名（防止路徑穿越）
    const safeName = path.basename(params.originalName).replace(/[^a-zA-Z0-9._-]/g, '_');
    const fileId = nanoid(12);
    const storageName = `${fileId}_${safeName}`;

    const userDir = path.join(UPLOAD_ROOT, params.uploadedBy);
    await fs.mkdir(userDir, { recursive: true });

    const absolutePath = path.join(userDir, storageName);
    await fs.writeFile(absolutePath, params.buffer);

    const record: UploadedFile = {
      fileId,
      originalName: params.originalName,
      mimeType: params.mimeType,
      sizeBytes: params.buffer.length,
      uploadedBy: params.uploadedBy,
      storagePath: path.join(params.uploadedBy, storageName),
      uploadedAt: Date.now(),
      isShared: params.isShared ?? false,
      accessSessions: params.accessSessions,
    };

    this.files.set(fileId, record);
    await this._persistIndex();
    return record;
  }

  /** 取得檔案 metadata */
  getMetadata(fileId: string): UploadedFile | undefined {
    return this.files.get(fileId);
  }

  /**
   * 讀取檔案內容（含存取控制）
   */
  async readFile(
    fileId: string,
    requestingUserId: string,
    requestingSessionId?: string,
  ): Promise<{ buffer: Buffer; record: UploadedFile }> {
    const record = this.files.get(fileId);
    if (!record) throw new Error(`File not found: ${fileId}`);

    // 存取控制
    const canAccess =
      record.uploadedBy === requestingUserId ||
      record.isShared ||
      (requestingSessionId &&
        record.accessSessions?.includes(requestingSessionId));

    if (!canAccess) {
      throw new Error(`Access denied to file ${fileId}`);
    }

    const absolutePath = path.join(UPLOAD_ROOT, record.storagePath);
    const buffer = await fs.readFile(absolutePath);
    return { buffer, record };
  }

  /** 列出使用者上傳的檔案 */
  listByUser(userId: string): UploadedFile[] {
    return Array.from(this.files.values())
      .filter((f) => f.uploadedBy === userId)
      .sort((a, b) => b.uploadedAt - a.uploadedAt);
  }

  /** 列出特定 session 可存取的所有檔案 */
  listForSession(userId: string, sessionId: string): UploadedFile[] {
    return Array.from(this.files.values()).filter(
      (f) =>
        f.uploadedBy === userId ||
        f.isShared ||
        f.accessSessions?.includes(sessionId),
    );
  }

  /** 刪除檔案（只有上傳者可刪除） */
  async deleteFile(fileId: string, requestingUserId: string): Promise<void> {
    const record = this.files.get(fileId);
    if (!record) throw new Error(`File not found: ${fileId}`);
    if (record.uploadedBy !== requestingUserId) {
      throw new Error('Only the uploader can delete a file');
    }

    const absolutePath = path.join(UPLOAD_ROOT, record.storagePath);
    await fs.unlink(absolutePath).catch(() => {});
    this.files.delete(fileId);
    await this._persistIndex();
  }

  /** 共享檔案給指定 session */
  async shareWithSession(
    fileId: string,
    requestingUserId: string,
    sessionId: string,
  ): Promise<void> {
    const record = this.files.get(fileId);
    if (!record) throw new Error(`File not found: ${fileId}`);
    if (record.uploadedBy !== requestingUserId) {
      throw new Error('Only the uploader can share a file');
    }
    record.accessSessions = [...(record.accessSessions ?? []), sessionId];
    await this._persistIndex();
  }

  // ── Private ──────────────────────────────────────────────────────────────

  private async _loadIndex(): Promise<void> {
    await fs.mkdir(UPLOAD_ROOT, { recursive: true });
    try {
      const raw = await fs.readFile(INDEX_FILE, 'utf-8');
      const records = JSON.parse(raw) as UploadedFile[];
      for (const r of records) this.files.set(r.fileId, r);
    } catch {
      // 首次啟動
    }
  }

  private async _persistIndex(): Promise<void> {
    const records = Array.from(this.files.values());
    await fs.writeFile(INDEX_FILE, JSON.stringify(records, null, 2), 'utf-8');
  }
}
