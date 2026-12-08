/** Shared by the independently built Orchestrator and Runner (keep the copies identical). */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const SHARED_FILES_EXTENSION = 'urn:agent-bot:shared-files:v1';
export const STORAGE_MARKER = '.agent-storage.json';
export interface FileReference { storageDomainId: string; relativePath: string }
export interface StorageBinding { storageDomainId: string; storageUserId: string }
export function issueStorageGrant(binding: StorageBinding, contextId: string, audience: string, issuer: string, deadlineAt: number, secret: string): string {
  const payload = Buffer.from(JSON.stringify({ ...binding, contextId, audience, issuer, expiresAt: Math.min(deadlineAt, Date.now() + 120_000) })).toString('base64url');
  return payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
}
export function verifyStorageGrant(token: unknown, contextId: string, audience: string, domain: string, secret: string): StorageBinding {
  if (typeof token !== 'string' || token.length > 8192 || !secret) throw new StorageError('STORAGE_GRANT_INVALID', 'A signed storage grant is required', 403);
  const [payload, signature, extra] = token.split('.');
  const actual = Buffer.from(signature ?? '', 'base64url');
  const expected = createHmac('sha256', secret).update(payload ?? '').digest();
  if (!payload || !signature || extra || actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new StorageError('STORAGE_GRANT_INVALID', 'Invalid storage grant signature', 403);
  let data;
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
  catch { throw new StorageError('STORAGE_GRANT_INVALID', 'Invalid storage grant', 403); }
  if (data.contextId !== contextId || data.audience !== audience || !data.issuer || data.storageDomainId !== domain
    || typeof data.storageUserId !== 'string' || !data.storageUserId || !Number.isSafeInteger(data.expiresAt)
    || data.expiresAt <= Date.now() || data.expiresAt > Date.now() + 300_000) throw new StorageError('STORAGE_GRANT_INVALID', 'Storage grant scope or expiry does not match', 403);
  safeUserId(data.storageUserId);
  return { storageDomainId: domain, storageUserId: data.storageUserId };
}
export class StorageError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}
export function safeUserId(userId: string): string {
  if (!userId || userId.includes('\0')) throw new StorageError('INVALID_USER', 'A verified storage user is required');
  // SMB/Windows commonly ignores case; encoded owners must remain distinct there too.
  if (/^[a-z0-9_-]{1,120}$/.test(userId) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(userId)) return userId;
  const encoded = Buffer.from(userId, 'utf8').toString('hex');
  return encoded.length <= 240 ? '~' + encoded : '~h' + createHash('sha256').update(userId).digest('hex');
}
export function relativeFilePath(input: string): string {
  if (typeof input !== 'string' || !input || input.length > 4096 || /[\x00-\x1f]/.test(input)) {
    throw new StorageError('INVALID_PATH', 'A non-empty relative file path is required');
  }
  const value = input.replace(/\\/g, '/');
  if (value.startsWith('/') || /^[a-zA-Z]:/.test(value)
    || value.split('/').some(part => !part || part === '.' || part === '..' || part.includes(':') || /[. ]$/.test(part))) {
    throw new StorageError('INVALID_PATH', 'Path must be relative to the current storage user');
  }
  return value;
}
export function fileIdForPath(relativePath: string, domain = process.env.STORAGE_DOMAIN_ID ?? 'shared-main'): string {
  return `f_${Buffer.from(JSON.stringify([domain, relativeFilePath(relativePath)]), 'utf8').toString('base64url')}`;
}
export function pathForFileId(fileId: string, domain = process.env.STORAGE_DOMAIN_ID ?? 'shared-main'): string {
  if (!/^f_[A-Za-z0-9_-]+$/.test(fileId)) throw new StorageError('FILE_NOT_FOUND', 'Unknown file reference', 404);
  let decoded: unknown;
  try { decoded = JSON.parse(Buffer.from(fileId.slice(2), 'base64url').toString('utf8')); }
  catch { throw new StorageError('INVALID_PATH', 'Invalid file reference'); }
  if (!Array.isArray(decoded) || decoded.length !== 2 || decoded[0] !== domain) throw new StorageError('STORAGE_DOMAIN_MISMATCH', 'File storage domain does not match', 422);
  const value = relativeFilePath(decoded[1]);
  if (fileIdForPath(value, domain) !== fileId) throw new StorageError('INVALID_PATH', 'Invalid file reference');
  return value;
}
export function validateFileRef(value: unknown, domain: string): FileReference {
  const ref = value as FileReference | null;
  if (!ref || ref.storageDomainId !== domain) throw new StorageError('STORAGE_DOMAIN_MISMATCH', 'File storage domain does not match', 422);
  return { storageDomainId: domain, relativePath: relativeFilePath(ref.relativePath) };
}
export async function assertStorageRoot(root: string, domain: string): Promise<string> {
  try {
    const real = await fs.realpath(root);
    const marker = JSON.parse(await fs.readFile(path.join(real, STORAGE_MARKER), 'utf8'));
    if (!domain || marker.storageDomainId !== domain || !(await fs.stat(real)).isDirectory()) throw new Error('Storage identity mismatch');
    return real;
  } catch {
    throw new StorageError('STORAGE_UNAVAILABLE', 'Shared storage is unavailable or has the wrong identity; initialize and mount the expected share', 503);
  }
}
/** Explicit provisioning only: runtime never creates the mount root or its marker. */
export async function initializeStorageRoot(root: string, domain: string): Promise<void> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(domain)) throw new StorageError('INVALID_DOMAIN', 'Invalid storage domain');
  const created = await fs.mkdir(root, { recursive: true, mode: 0o777 });
  if (created) await fs.chmod(root, 0o777);
  try { await fs.writeFile(path.join(root, STORAGE_MARKER), JSON.stringify({ storageDomainId: domain, version: 1 }) + '\n', { flag: 'wx' }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  await assertStorageRoot(root, domain);
}
export async function storageUserRoot(root: string, domain: string, userId: string): Promise<string> {
  const realRoot = await assertStorageRoot(root, domain);
  const directory = path.join(realRoot, safeUserId(userId));
  const created = await fs.mkdir(directory, { mode: 0o777 }).then(() => true).catch(error => { if (error.code !== 'EEXIST') throw error; return false; });
  if (created) await fs.chmod(directory, 0o777);
  const stat = await fs.lstat(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()
      || path.resolve(path.dirname(await fs.realpath(directory))) !== path.resolve(realRoot)) {
    throw new StorageError('ACCESS_DENIED', 'Storage user root must be a directory inside the share', 403);
  }
  return directory;
}
/** Reject links at every component, including dangling links and write ancestors. */
export async function resolveStoragePath(root: string, domain: string, userId: string, relativePath: string, createParents = false): Promise<string> {
  const normalized = relativeFilePath(relativePath);
  const directory = await storageUserRoot(root, domain, userId);
  const parts = normalized.split('/');
  let current = directory;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    if (i < parts.length - 1 && createParents) {
      const created = await fs.mkdir(current, { mode: 0o777 }).then(() => true).catch(error => { if (error.code !== 'EEXIST') throw error; return false; });
      if (created) await fs.chmod(current, 0o777);
    }
    const stat = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT' && i === parts.length - 1) return null; throw error; });
    if (stat?.isSymbolicLink() || (stat && i < parts.length - 1 && !stat.isDirectory())) {
      throw new StorageError('ACCESS_DENIED', 'File path crosses a link or non-directory', 403);
    }
  }
  return current;
}
/** Shared filesystem lock coordinates API writers across processes/nodes. */
export async function withStoragePathLock<T>(target: string, operation: () => Promise<T>): Promise<T> {
  const key = path.basename(target).normalize('NFC').toLowerCase();
  const lock = path.join(path.dirname(target), '.upload-lock-' + createHash('sha256').update(key).digest('hex'));
  let handle;
  try { handle = await fs.open(lock, 'wx'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new StorageError('FILE_CONFLICT', 'Another file operation is writing this path', 409); throw error; }
  try { return await operation(); }
  finally { await handle.close(); await fs.unlink(lock).catch(() => undefined); }
}
export async function writeStorageFile(root: string, domain: string, userId: string, relativePath: string, content: Buffer, overwrite = false): Promise<void> {
  const target = await resolveStoragePath(root, domain, userId, relativePath, true);
  await withStoragePathLock(target, async () => {
    const temporary = path.join(path.dirname(target), '.upload-' + randomUUID() + '.part');
    try {
      const existing = await fs.lstat(target).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (existing && (!overwrite || !existing.isFile() || existing.isSymbolicLink())) throw new StorageError('FILE_CONFLICT', 'File already exists; choose another path or explicitly overwrite', 409);
      await fs.writeFile(temporary, content, { flag: 'wx', mode: 0o666 });
      await fs.chmod(temporary, 0o666);
      await fs.rename(temporary, target);
    } finally { await fs.unlink(temporary).catch(() => undefined); }
  });
}
export interface StoredFile { relativePath: string; size: number; modifiedAt: number }
export async function resolveStoredFile(root: string, domain: string, userId: string, relativePath: string) {
  try {
    const containerPath = await resolveStoragePath(root, domain, userId, relativePath);
    const stat = await fs.stat(containerPath);
    if (!stat.isFile()) throw new StorageError('FILE_NOT_FOUND', 'Attachment is not a file', 404);
    return { containerPath, stat };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new StorageError('FILE_NOT_FOUND', '找不到指定檔案，請重新選取或上傳；若仍找不到，請確認共用儲存掛載。', 404);
    throw error;
  }
}
export async function listStorageFiles(root: string, domain: string, userId: string): Promise<StoredFile[]> {
  const directory = await storageUserRoot(root, domain, userId);
  const results: StoredFile[] = [];
  async function visit(current: string, prefix: string) {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || entry.name.startsWith('.upload-')) continue;
      const relativePath = prefix + entry.name;
      if (entry.isDirectory()) await visit(path.join(current, entry.name), relativePath + '/');
      else if (entry.isFile()) {
        const stat = await fs.lstat(path.join(current, entry.name));
        if (stat.isFile()) results.push({ relativePath, size: stat.size, modifiedAt: stat.mtimeMs });
      }
    }
  }
  await visit(directory, '');
  return results.sort((a, b) => b.modifiedAt - a.modifiedAt || a.relativePath.localeCompare(b.relativePath));
}
export async function resolveFileReferences(root: string, domain: string, binding: StorageBinding | undefined, values: unknown) {
  if (!Array.isArray(values) || values.length > 32) throw new StorageError('INVALID_FILE_REFS', 'Expected at most 32 shared file references');
  if (!values.length) return [];
  if (!binding || binding.storageDomainId !== domain) throw new StorageError('STORAGE_BINDING_REQUIRED', 'An authenticated storage binding is required', 403);
  return Promise.all(values.map(async value => {
    const fileRef = validateFileRef(value, domain);
    const { containerPath } = await resolveStoredFile(root, domain, binding.storageUserId, fileRef.relativePath);
    return { fileRef, fileId: fileIdForPath(fileRef.relativePath, domain), containerPath,
      originalName: path.posix.basename(fileRef.relativePath), mimeType: 'application/octet-stream' };
  }));
}
