import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { ORCHESTRATOR_BASE_URL, SESSION_ROOT } from '../config.js';
import type { FileService } from './file-service.js';
import type { UploadedFile } from '../types.js';
import { FilePolicyError } from './file-policy.js';
import { StorageError } from './shared-storage.js';

export const DOWNLOAD_PATH = '/api/attachment-download';
const ttlMs = 5 * 60_000;
const maxTicketLength = 12_000;

function downloadBase(value: string): string | undefined {
  if (!value) return;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password
    || /[?#]/.test(url.href)) {
    console.warn('[attachments] Downloads disabled: the attachment base must be an absolute HTTP(S) URL without credentials, query or fragment');
    return;
  }
  if (/(?:^|\.)localhost\.?$|^127\.|^(?:0\.0\.0\.0|\[::(?:1|ffff:7f[0-9a-f]{2}:[0-9a-f]+)?\])$/.test(url.hostname)) return;
  return url.href.replace(/\/+$/, '');
}

function downloadKey(sessionRoot: string): Buffer {
  // SESSION_ROOT is private Orchestrator state, not the mounted user-file share.
  const file = path.join(sessionRoot, '.attachment-url-key');
  const read = () => {
    const value = readFileSync(file, 'utf8');
    if (!/^[0-9a-f]{64}$/.test(value)) throw new Error('Stored attachment URL key is invalid; restore it from private Orchestrator state');
    return Buffer.from(value, 'hex');
  };
  try { return read(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  mkdirSync(sessionRoot, { recursive: true });
  const key = randomBytes(32);
  try {
    writeFileSync(file, key.toString('hex'), { flag: 'wx', mode: 0o600, flush: true });
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return read();
  }
}

/** Only the publishing Orchestrator has the key; peers get an opaque ticket for one version of one file. */
export class ExternalDownloads {
  private readonly endpoint?: string;
  private readonly key?: Buffer;

  constructor(private readonly files: FileService, sessionRoot = SESSION_ROOT, downloadUrlBase = ORCHESTRATOR_BASE_URL) {
    const base = downloadBase(downloadUrlBase.trim());
    if (!base) return;
    this.endpoint = base + DOWNLOAD_PATH;
    this.key = downloadKey(sessionRoot);
  }

  get enabled(): boolean { return Boolean(this.endpoint); }

  toolGrant(owner: string, fileId: string, deadline: number): string | undefined {
    if (!this.key) return undefined;
    const signature = createHmac('sha256', this.key)
      .update(JSON.stringify(['tool-download:v1', owner, fileId, deadline])).digest('base64url');
    return `${deadline}.${signature}`;
  }

  async issueForTool(owner: string, fileId: string, grant: unknown) {
    const match = typeof grant === 'string' && /^(\d{1,15})\.[\w-]{43}$/.exec(grant);
    const deadline = match ? Number(match[1]) : 0;
    const expected = this.toolGrant(owner, fileId, deadline);
    if (!match || !expected || deadline <= Date.now() || expected.length !== match[0].length
        || !timingSafeEqual(Buffer.from(expected), Buffer.from(match[0])))
      throw new StorageError('TOOL_ATTACHMENT_DENIED', 'This file is not authorized for publication', 403);
    return this.issue(await this.files.getMetadata(fileId, owner), deadline);
  }

  async issue(record: UploadedFile, deadline: number) {
    if (!this.endpoint || !this.key) throw new StorageError('ATTACHMENT_URL_DISABLED', 'External attachment downloads are not configured', 422);
    const { buffer, mimeType } = await this.files.readForDownload(record);
    const expires = Math.min(deadline, Date.now() + ttlMs);
    if (!Number.isSafeInteger(expires) || expires <= Date.now()) throw new StorageError('ATTACHMENT_EXPIRED', 'Attachment deadline has expired', 410);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const payload = JSON.stringify([record.uploadedBy, record.fileId, expires, createHash('sha256').update(buffer).digest('hex')]);
    const encrypted = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
    const ticket = Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
    if (ticket.length > maxTicketLength) throw new StorageError('ATTACHMENT_URL_TOO_LONG', 'Attachment identity exceeds the download URL limit', 422);
    return { url: `${this.endpoint}?ticket=${ticket}`, filename: record.originalName, mediaType: mimeType };
  }

  async redeem(ticket: unknown) {
    const invalid = () => new StorageError('DOWNLOAD_NOT_FOUND', 'Download is invalid or expired', 404);
    if (!this.key || typeof ticket !== 'string' || ticket.length > maxTicketLength || !/^[\w-]+$/.test(ticket)) throw invalid();
    const bytes = Buffer.from(ticket, 'base64url');
    if (bytes.length <= 28 || bytes.toString('base64url') !== ticket) throw invalid();
    const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    let payload: string;
    try { payload = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'); }
    catch { throw invalid(); } // GCM authentication failed.
    const [owner, fileId, expires, hash] = JSON.parse(payload);
    if (expires <= Date.now()) throw invalid();
    const record = await this.files.getMetadata(fileId, owner);
    const file = await this.files.readForDownload(record);
    if (expires <= Date.now() || createHash('sha256').update(file.buffer).digest('hex') !== hash) throw invalid();
    return { ...file, filename: record.originalName };
  }
}

export function externalDownloadRouter(downloads: ExternalDownloads) {
  const router = Router();
  router.get('/', async (req, res, next) => {
    res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'" });
    try {
      const { buffer, mimeType, filename } = await downloads.redeem(req.query.ticket);
      res.attachment(filename).type(mimeType).send(buffer);
    } catch (error) {
      if (error instanceof StorageError || error instanceof FilePolicyError || (error as NodeJS.ErrnoException).code === 'ENOENT')
        return res.status(error instanceof StorageError && error.status === 503 ? 503 : 404).end();
      next(error);
    }
  });
  return router;
}
