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
 *   - 檔案類型政策（file-policy.ts：副檔名白名單決定 MIME，拒絕執行檔）
 *   - 大小限制（由 MAX_FILE_SIZE_BYTES 控制）
 */

import fs from 'fs/promises';
import path from 'path';
import { nanoid } from 'nanoid';
import { createHash } from 'node:crypto';
import { CONTAINER_SHARED_DIR, MAX_FILE_SIZE_BYTES, UPLOAD_ROOT } from '../config.js';
import type { UploadedFile } from '../types.js';
import { resolveUploadType } from './file-policy.js';

/** Runner-visible path; records written by a Windows host may contain backslashes. */
export function sharedContainerPath(storagePath: string): string {
  return `${CONTAINER_SHARED_DIR}/${storagePath.replace(/\\/g, '/')}`;
}

export class FileService {
  private files = new Map<string, UploadedFile>();
  readonly ready: Promise<void>;
  private persistence = Promise.resolve();

  constructor(private readonly root = UPLOAD_ROOT) {
    this.ready = this._loadIndex();
  }

  /**
   * 儲存上傳的檔案
   */
  async saveFile(params: {
    buffer: Buffer;
    originalName: string;
    /** Client- or peer-declared type; informational only, the stored type comes from the file policy. */
    mimeType?: string;
    uploadedBy: string;
    isShared?: boolean;
    accessSessions?: string[];
    source?: UploadedFile['source'];
    sessionBound?: boolean;
  }): Promise<UploadedFile> {
    await this.ready;
    if (params.buffer.length > MAX_FILE_SIZE_BYTES) {
      throw new Error(
        `File too large: ${params.buffer.length} bytes (max ${MAX_FILE_SIZE_BYTES})`,
      );
    }
    const mimeType = resolveUploadType(params.originalName, params.buffer);

    const sha256 = createHash('sha256').update(params.buffer).digest('hex');
    if (params.source) {
      const source = params.source;
      const existing = [...this.files.values()].find(file =>
        file.uploadedBy === params.uploadedBy && file.sha256 === sha256
        && file.source?.sessionId === source.sessionId && file.source?.runId === source.runId
        && file.source?.agentId === source.agentId && file.source?.path === source.path);
      if (existing) return existing;
    }
    // 清理檔名（防止路徑穿越）
    const safeName = path.basename(params.originalName).replace(/[^a-zA-Z0-9._-]/g, '_');
    const fileId = nanoid(12);
    const storageName = `${fileId}_${safeName}`;

    const userDir = path.join(this.root, params.uploadedBy);
    await fs.mkdir(userDir, { recursive: true });

    const absolutePath = path.join(userDir, storageName);
    await fs.writeFile(absolutePath, params.buffer);

    const record: UploadedFile = {
      fileId,
      originalName: params.originalName,
      mimeType,
      sizeBytes: params.buffer.length,
      uploadedBy: params.uploadedBy,
      storagePath: path.posix.join(params.uploadedBy, storageName),
      uploadedAt: Date.now(),
      isShared: params.isShared ?? false,
      accessSessions: params.accessSessions,
      sha256,
      source: params.source,
      ...(params.sessionBound ? { sessionBound: true } : {}),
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
    await this.ready;
    const record = this.files.get(fileId) ?? this.findByContainerPath(fileId);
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

    const absolutePath = path.join(this.root, record.storagePath);
    const buffer = await fs.readFile(absolutePath);
    return { buffer, record };
  }

  /** Agents often pass the read_shared_file path instead of the fileId it identifies. */
  private findByContainerPath(value: string): UploadedFile | undefined {
    const normalized = value.replace(/\\/g, '/');
    if (!normalized.startsWith(`${CONTAINER_SHARED_DIR}/`)) return undefined;
    return [...this.files.values()].find(file => sharedContainerPath(file.storagePath) === normalized);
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
        (f.uploadedBy === userId || f.isShared) && f.accessSessions?.includes(sessionId),
    );
  }

  /** 刪除檔案（只有上傳者可刪除） */
  async deleteFile(fileId: string, requestingUserId: string): Promise<void> {
    const record = this.files.get(fileId);
    if (!record) throw new Error(`File not found: ${fileId}`);
    if (record.uploadedBy !== requestingUserId) {
      throw new Error('Only the uploader can delete a file');
    }

    const absolutePath = path.join(this.root, record.storagePath);
    await fs.unlink(absolutePath).catch(() => {});
    this.files.delete(fileId);
    await this._persistIndex();
  }

  /**
   * Deletes session-bound copies that no live local session can reach.
   * `onlySessions` limits the scan to copies of just-deleted sessions so in-flight copies are untouched.
   */
  async releaseSessions(isLive: (sessionId: string) => boolean, onlySessions?: Iterable<string>): Promise<number> {
    await this.ready;
    const scope = onlySessions ? new Set(onlySessions) : undefined;
    const removed = [...this.files.values()].filter(record =>
      record.sessionBound
      && (!scope || record.accessSessions?.some(id => scope.has(id)))
      && !record.accessSessions?.some(isLive));
    for (const record of removed) {
      await fs.rm(path.join(this.root, record.storagePath), { force: true });
      this.files.delete(record.fileId);
    }
    if (removed.length) await this._persistIndex();
    return removed.length;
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
    await fs.mkdir(this.root, { recursive: true });
    try {
      const raw = await fs.readFile(path.join(this.root, 'files.json'), 'utf-8');
      const records = JSON.parse(raw) as UploadedFile[];
      for (const r of records) this.files.set(r.fileId, r);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private async _persistIndex(): Promise<void> {
    const records = Array.from(this.files.values());
    const next = this.persistence.then(async () => {
      const indexFile = path.join(this.root, 'files.json');
      const temporary = `${indexFile}.${nanoid(8)}.tmp`;
      await fs.writeFile(temporary, JSON.stringify(records, null, 2), 'utf8');
      await fs.rename(temporary, indexFile);
    });
    this.persistence = next.catch(error => console.error('[FileService] Index persistence failed:', error));
    await next;
  }
}
