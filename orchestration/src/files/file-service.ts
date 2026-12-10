import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { FILE_ROOT, CONTAINER_FILE_ROOT, MAX_FILE_SIZE_BYTES, STORAGE_DOMAIN_ID } from '../config.js';
import type { UploadedFile } from '../types.js';
import { resolveUploadType } from './file-policy.js';
import { ExternalDownloads } from './external-download.js';
import {
  assertStorageRoot, fileIdForPath, pathForFileId, relativeFilePath, resolveStoragePath,
  storageUserRoot, safeUserId, listStorageFiles, writeStorageFile, validateFileRef, StorageError, resolveStoredFile,
  type FileReference, withStoragePathLock,
} from './shared-storage.js';

export function sharedContainerPath(storagePath: string): string {
  return `${CONTAINER_FILE_ROOT.replace(/\\/g, '/').replace(/\/$/, '')}/${storagePath.replace(/\\/g, '/')}`;
}

/** The shared directory is authoritative. IDs encode user-relative paths, never a node-local index. */
export class FileService {
  readonly ready: Promise<void>;
  readonly downloads = new ExternalDownloads(this);
  constructor(readonly root = FILE_ROOT, readonly storageDomainId = STORAGE_DOMAIN_ID) {
    this.ready = assertStorageRoot(root, storageDomainId).then(() => undefined);
  }
  authorizeToolInputs(refs: FileReference[], owner: string, deadline: number) {
    return refs.map(value => {
      const ref = validateFileRef(value, this.storageDomainId);
      const toolGrant = this.downloads.toolGrant(owner, fileIdForPath(ref.relativePath, this.storageDomainId), deadline);
      return toolGrant ? { ...ref, toolGrant } : ref;
    });
  }
  private record(userId: string, relativePath: string, size: number, modifiedAt: number): UploadedFile {
    return {
      fileId: fileIdForPath(relativePath, this.storageDomainId), fileRef: { storageDomainId: this.storageDomainId, relativePath },
      relativePath, originalName: path.posix.basename(relativePath), mimeType: resolveUploadType(relativePath, Buffer.alloc(0)),
      sizeBytes: size, uploadedBy: userId, storagePath: path.posix.join(safeUserId(userId), relativePath),
      uploadedAt: modifiedAt, isShared: false,
    };
  }
  async saveFile(params: {
    buffer: Buffer; originalName: string; relativePath?: string; overwrite?: boolean; mimeType?: string;
    uploadedBy: string; isShared?: boolean; accessSessions?: string[]; source?: UploadedFile['source']; sessionBound?: boolean;
  }): Promise<UploadedFile> {
    await this.ready;
    if (params.isShared) throw new StorageError('SHARING_UNSUPPORTED', 'Shared storage files remain scoped to their owner', 422);
    if (params.buffer.length > MAX_FILE_SIZE_BYTES) throw new StorageError('FILE_TOO_LARGE', 'File exceeds the upload limit', 413);
    const relative = relativeFilePath(params.relativePath ?? params.originalName);
    resolveUploadType(relative, params.buffer);
    await writeStorageFile(this.root, this.storageDomainId, params.uploadedBy, relative, params.buffer, params.overwrite);
    return { ...await this.describePath(relative, params.uploadedBy), source: params.source };
  }
  async describePath(relativePath: string, userId: string, withHash = false): Promise<UploadedFile> {
    await this.ready;
    const relative = relativeFilePath(relativePath);
    const { containerPath: absolute, stat } = await resolveStoredFile(this.root, this.storageDomainId, userId, relative);
    const record = this.record(userId, relative, stat.size, stat.mtimeMs);
    if (withHash) {
      const content = await fs.readFile(absolute);
      record.mimeType = resolveUploadType(relative, content);
      record.sha256 = createHash('sha256').update(content).digest('hex');
    }
    return record;
  }
  async resolveReference(ref: FileReference, userId: string): Promise<UploadedFile> {
    return this.describePath(validateFileRef(ref, this.storageDomainId).relativePath, userId);
  }
  async getMetadata(fileId: string, userId: string): Promise<UploadedFile> {
    return this.describePath(pathForFileId(fileId, this.storageDomainId), userId);
  }
  async readFile(fileId: string, userId: string, _sessionId?: string): Promise<{ buffer: Buffer; record: UploadedFile }> {
    const record = await this.getMetadata(fileId, userId);
    const absolute = await resolveStoragePath(this.root, this.storageDomainId, userId, record.relativePath!);
    const buffer = await fs.readFile(absolute);
    record.mimeType = resolveUploadType(record.originalName, buffer);
    return { buffer, record };
  }
  async readForDownload(record: UploadedFile) {
    const { containerPath, stat } = await resolveStoredFile(this.root, this.storageDomainId, record.uploadedBy, record.relativePath!);
    const handle = await fs.open(containerPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev)
        throw new StorageError('FILE_CHANGED', 'Attachment changed during download', 409);
      const { size } = current;
      if (size > MAX_FILE_SIZE_BYTES) throw new StorageError('FILE_TOO_LARGE', 'Attachment exceeds the download limit', 413);
      const bytes = Buffer.alloc(size + 1);
      let used = 0;
      while (used < bytes.length) {
        const { bytesRead } = await handle.read(bytes, used, bytes.length - used, used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      if (used !== size) throw new StorageError('FILE_CHANGED', 'Attachment changed during download', 409);
      const buffer = bytes.subarray(0, used);
      return { buffer, mimeType: resolveUploadType(record.originalName, buffer) };
    } finally { await handle.close(); }
  }
  async listByUser(userId: string): Promise<UploadedFile[]> {
    await this.ready;
    const files = await listStorageFiles(this.root, this.storageDomainId, userId);
    return files.flatMap(file => {
      try { return [this.record(userId, file.relativePath, file.size, file.modifiedAt)]; }
      catch { return []; }
    });
  }
  async listForSession(userId: string, _sessionId: string): Promise<UploadedFile[]> { return this.listByUser(userId); }
  async deleteFile(fileId: string, userId: string): Promise<void> {
    const record = await this.getMetadata(fileId, userId);
    await fs.unlink(await resolveStoragePath(this.root, this.storageDomainId, userId, record.relativePath!));
  }
  async deletePath(relativePath: string, userId: string, recursive = false): Promise<void> {
    const target = await resolveStoragePath(this.root, this.storageDomainId, userId, relativePath);
    const stat = await fs.lstat(target);
    if (stat.isDirectory() && !recursive) throw new StorageError('DIRECTORY_NOT_EMPTY', 'Directory deletion requires recursive=true', 409);
    await fs.rm(target, { recursive: stat.isDirectory(), force: false });
  }
  /** Session cleanup only releases execution data; user files always survive. */
  async releaseSessions(_isLive: (sessionId: string) => boolean, _onlySessions?: Iterable<string>): Promise<number> { return 0; }
  async shareWithSession(fileId: string, userId: string, _sessionId: string): Promise<void> { await this.getMetadata(fileId, userId); }
  async createDirectory(relativePath: string, userId: string): Promise<void> {
    const target = await resolveStoragePath(this.root, this.storageDomainId, userId, relativePath, true);
    await fs.mkdir(target, { mode: 0o777 });
    await fs.chmod(target, 0o777);
  }
  async renameFile(fileId: string, relativePath: string, userId: string): Promise<UploadedFile> {
    const current = await this.getMetadata(fileId, userId);
    const target = await resolveStoragePath(this.root, this.storageDomainId, userId, relativePath, true);
    await withStoragePathLock(target, async () => {
      try { await fs.lstat(target); throw new StorageError('FILE_CONFLICT', 'Destination already exists', 409); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const original = await resolveStoragePath(this.root, this.storageDomainId, userId, current.relativePath!);
      await fs.rename(original, target);
    });
    return this.describePath(relativePath, userId);
  }
  async userRoot(userId: string): Promise<string> { return storageUserRoot(this.root, this.storageDomainId, userId); }
  async movePath(source: string, destination: string, userId: string): Promise<void> {
    const from = relativeFilePath(source), to = relativeFilePath(destination);
    if (from === to) return;
    if (to.startsWith(from + '/')) throw new StorageError('INVALID_PATH', 'Cannot move a directory into itself', 400);
    const root = await this.userRoot(userId);
    const original = await resolveStoragePath(this.root, this.storageDomainId, userId, from);
    const target = await resolveStoragePath(this.root, this.storageDomainId, userId, to, true);
    // Verify both absolute paths stay below this user's validated share before moving a tree.
    for (const value of [original, target]) {
      const relative = path.relative(root, value);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new StorageError('ACCESS_DENIED', 'Move must stay inside the user root', 403);
    }
    const stat = await fs.lstat(original);
    if (stat.isFile()) resolveUploadType(to, Buffer.alloc(0));
    await withStoragePathLock(target, async () => {
      try { await fs.lstat(target); throw new StorageError('FILE_CONFLICT', 'Destination already exists', 409); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      await fs.rename(original, target);
    });
  }
  async listDirectory(relativePath: string, userId: string) {
    await this.ready;
    const root = await this.userRoot(userId);
    const directory = relativePath ? await resolveStoragePath(this.root, this.storageDomainId, userId, relativePath) : root;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const visible = entries.filter(entry => !entry.isSymbolicLink() && !entry.name.startsWith('.upload-'));
    return Promise.all(visible.map(async entry => {
      const stat = await fs.stat(path.join(directory, entry.name));
      return { name: entry.name, isDirectory: entry.isDirectory(), size: stat.size, modifiedAt: stat.mtimeMs };
    }));
  }
}
