import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentCard, Message, Part, Task } from '@a2a-js/sdk';
import { FILE_ROOT, STORAGE_DOMAIN_ID } from '../config.js';
import { resolveStoredFile, validateFileRef, withStoragePathLock, writeStorageFile, type FileReference } from '../shared-storage.js';
import { resolveUploadType } from './file-policy.js';
import { fetchFileSource, FileSourceError } from './file-download.js';

const defaultExtensions = new Map(Object.entries({
  'text/plain': 'txt', 'text/markdown': 'md', 'text/csv': 'csv', 'application/json': 'json',
  'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp',
}));
export const STANDARD_MODES = [...defaultExtensions.keys()];
const maxFiles = 8, maxParts = 32, maxBytes = 4 * 1024 * 1024, timeoutMs = 15_000;

// RequestContext and ResultManager structuredClone Buffer values to Uint8Array. The Runner's
// persistent store already round-trips Buffers, but JSON.stringify(Uint8Array) loses its type.
export function persistableFileParts(task: Task): Task {
  const normalize = <T extends { parts: Part[] }>(entry: T): T => {
    if (!entry.parts.some(p => p.content?.$case === 'raw' && !Buffer.isBuffer(p.content.value))) return entry;
    return { ...entry, parts: entry.parts.map(part => part.content?.$case === 'raw'
      ? { ...part, content: { $case: 'raw', value: Buffer.from(part.content.value) } } : part) };
  };
  return { ...task, history: task.history.map(normalize), artifacts: task.artifacts.map(normalize),
    ...(task.status?.message ? { status: { ...task.status, message: normalize(task.status.message) } } : {}) };
}

function safeName(name: string): string {
  if (!name || name !== name.trim() || name.startsWith('.') || name.endsWith('.') || Buffer.byteLength(name) > 180
    || /[\\/:*?"<>|`\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)
    || /^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\s*\.|$)/i.test(name)) {
    throw new Error('A2A_FILENAME_INVALID: expected a safe, non-hidden filename');
  }
  return name;
}

// The protobuf JSON adapter otherwise silently decodes malformed base64 and coerces non-strings.
export function validateWireFiles(parts: unknown): void {
  if (!Array.isArray(parts)) return;
  if (parts.length > maxParts) throw new Error('A2A_INPUT_LIMIT: too many message parts');
  let total = 0, count = 0;
  for (const part of parts) {
    if (!part || typeof part !== 'object' || (!('raw' in part) && !('url' in part))) continue;
    if (++count > maxFiles) throw new Error('A2A_INPUT_LIMIT: too many files');
    if (['text', 'data', 'raw', 'url'].filter(key => key in part).length !== 1
      || (part.filename !== undefined && typeof part.filename !== 'string')
      || (part.mediaType !== undefined && typeof part.mediaType !== 'string')
      || (part.media_type !== undefined && typeof part.media_type !== 'string')
      || ('url' in part && typeof part.url !== 'string')) throw new Error('A2A_INPUT_INVALID: malformed file part');
    if ('raw' in part) {
      const raw = part.raw;
      if (typeof raw !== 'string' || raw.length > 4 * Math.ceil((maxBytes - total) / 3)) {
        throw new Error('A2A_INPUT_LIMIT: invalid or oversized raw file');
      }
      const normalized = raw.replaceAll('-', '+').replaceAll('_', '/');
      const bytes = Buffer.from(normalized, 'base64');
      const encoded = bytes.toString('base64');
      if (normalized !== encoded && normalized !== encoded.replace(/=+$/, '')) throw new Error('A2A_INPUT_INVALID: invalid base64');
      total += bytes.length;
      if (total > maxBytes) throw new Error('A2A_INPUT_LIMIT: files exceed 4 MiB');
    }
  }
}

async function download(url: string, mime: string, remaining: number, signal: AbortSignal): Promise<Buffer> {
  const response = await fetchFileSource(url, signal);
  const reader = response.body?.getReader();
  try {
    if (response.status !== 200 || !reader) throw new FileSourceError('A2A_DOWNLOAD_FAILED', `HTTP ${response.status}`);
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if ((type && type !== 'application/octet-stream' && type !== mime)
      || !['identity', null].includes(response.headers.get('content-encoding'))) {
      throw new Error('A2A_INPUT_UNSUPPORTED: download MIME or encoding does not match the file part');
    }
    if (Number(response.headers.get('content-length')) > remaining) throw new Error('A2A_INPUT_LIMIT: files exceed 4 MiB');
    let size = 0;
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read().catch(() => { throw new FileSourceError('A2A_DOWNLOAD_FAILED', 'download body interrupted or timed out'); });
      if (done) return Buffer.concat(chunks, size);
      if ((size += value.byteLength) > remaining) throw new Error('A2A_INPUT_LIMIT: files exceed 4 MiB');
      chunks.push(value);
    }
  } finally { await reader?.cancel().catch(() => undefined); }
}

const baseMime = (value: string) => value.split(';', 1)[0].trim().toLowerCase();
const partMime = (part: Part) => part.mediaType ? baseMime(part.mediaType) : part.content?.$case === 'text' ? 'text/plain' : '';
export function negotiateStandardModes(message: Message, card: AgentCard, requested: string[] = []): Set<string> {
  const types = message.parts.map(partMime);
  const skills = card.skills.length ? card.skills : [{ inputModes: card.defaultInputModes, outputModes: card.defaultOutputModes }];
  const matching = skills.filter(skill => types.every(type => skill.inputModes.includes(type)));
  if (!matching.length) throw new Error('A2A_INPUT_UNSUPPORTED: no advertised skill accepts these message parts');
  const accepted = new Set(requested.map(baseMime));
  const output = new Set(matching.flatMap(skill => skill.outputModes).filter(type => !accepted.size
    || accepted.has(type) || accepted.has('*/*') || accepted.has(type.split('/')[0] + '/*')));
  if (!output.size) throw new Error('A2A_OUTPUT_UNSUPPORTED: no mutually supported response MIME');
  return output;
}

export async function receiveStandardMessage(message: Message, owner: string, taskSignal: AbortSignal) {
  const text: string[] = [];
  const files: Array<{ name: string; bytes: Buffer }> = [];
  let total = 0;
  const signal = AbortSignal.any([taskSignal, AbortSignal.timeout(timeoutMs)]);
  for (const part of message.parts) {
    const content = part.content;
    const mime = partMime(part);
    if (content?.$case === 'text' && mime === 'text/plain') { text.push(content.value); continue; }
    if (content?.$case !== 'url' && content?.$case !== 'raw') throw new Error('A2A_INPUT_UNSUPPORTED: expected text, raw or URL file');
    const ext = defaultExtensions.get(mime);
    if (!ext) throw new Error('A2A_INPUT_UNSUPPORTED: explicit supported file MIME required');
    if (files.length >= maxFiles) throw new Error('A2A_INPUT_LIMIT: too many files');
    const name = safeName(part.filename || `attachment-${files.length + 1}.${ext}`);
    if (resolveUploadType(name, Buffer.alloc(0)) !== mime) throw new Error('A2A_INPUT_UNSUPPORTED: filename and MIME disagree');
    const bytes = content.$case === 'raw' ? Buffer.from(content.value) : await download(content.value, mime, maxBytes - total, signal);
    if ((total += bytes.length) > maxBytes) throw new Error('A2A_INPUT_LIMIT: files exceed 4 MiB');
    resolveUploadType(name, bytes);
    files.push({ name, bytes });
  }
  const prompt = text.join('\n').trim();
  if (!prompt && !files.length) throw new Error('A2A_INPUT_INVALID: message must contain non-empty text or files');
  const batch = randomUUID();
  const attachments: { fileRef: FileReference }[] = [];
  const written: { relativePath: string; stat: Stats }[] = [];
  try {
    for (const [index, file] of files.entries()) {
      signal.throwIfAborted();
      const relativePath = `a2a-inputs/${batch}/${index + 1}/${file.name}`;
      await writeStorageFile(FILE_ROOT, STORAGE_DOMAIN_ID, owner, relativePath, file.bytes);
      const { stat } = await resolveStoredFile(FILE_ROOT, STORAGE_DOMAIN_ID, owner, relativePath);
      written.push({ relativePath, stat });
      attachments.push({ fileRef: { storageDomainId: STORAGE_DOMAIN_ID, relativePath } });
    }
    signal.throwIfAborted();
  } catch (error) {
    for (const { relativePath, stat } of written) {
      try {
        const { containerPath } = await resolveStoredFile(FILE_ROOT, STORAGE_DOMAIN_ID, owner, relativePath);
        await withStoragePathLock(containerPath, async () => {
          const current = await fs.lstat(containerPath);
          if (current.isFile() && current.dev === stat.dev && current.ino === stat.ino
            && current.ctimeMs === stat.ctimeMs && current.mtimeMs === stat.mtimeMs && current.size === stat.size) {
            await fs.unlink(containerPath);
          }
        });
      } catch { /* Leave changed, locked or unavailable paths alone. Never recursively remove a user directory. */ }
    }
    throw error;
  }
  return { message: prompt || 'Process the attached files.', ...(attachments.length ? { attachments } : {}) };
}

export function collectLinkedFile(paths: Set<string>, event: Record<string, unknown>): void {
  if (event.type !== 'tool_end' || event.toolName !== 'link_file' || event.isError !== false) return;
  const details = event.details as { fileRef?: unknown; isError?: boolean } | undefined;
  if (details?.isError) return;
  const { relativePath } = validateFileRef(details?.fileRef, STORAGE_DOMAIN_ID);
  relativePath.split('/').forEach(safeName);
  paths.add(relativePath);
  if (paths.size > maxFiles) throw new Error('A2A_OUTPUT_LIMIT: too many linked files');
}

export async function readLinkedParts(paths: Set<string>, owner: string, modes: Set<string>, taskSignal: AbortSignal): Promise<Part[]> {
  const signal = AbortSignal.any([taskSignal, AbortSignal.timeout(timeoutMs)]);
  const parts: Part[] = [];
  let remaining = maxBytes;
  for (const relativePath of paths) {
    signal.throwIfAborted();
    const filename = path.posix.basename(relativePath);
    const mime = resolveUploadType(filename, Buffer.alloc(0));
    if (!modes.has(mime)) throw new Error('A2A_OUTPUT_UNSUPPORTED: linked file MIME was not negotiated');
    const { containerPath, stat } = await resolveStoredFile(FILE_ROOT, STORAGE_DOMAIN_ID, owner, relativePath);
    const file = await fs.open(containerPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const current = await file.stat();
      if (!current.isFile() || current.nlink > 1 || current.ino !== stat.ino || current.dev !== stat.dev) {
        throw new Error('A2A_OUTPUT_INVALID: linked file changed or is not an ordinary file');
      }
      if (current.size > remaining) throw new Error('A2A_OUTPUT_LIMIT: linked files exceed 4 MiB');
      const bytes = Buffer.alloc(current.size + 1);
      let total = 0;
      while (total < bytes.length) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(bytes, total, bytes.length - total, total);
        if (!bytesRead) break;
        total += bytesRead;
      }
      if (total !== current.size || current.mtimeMs !== (await file.stat()).mtimeMs) throw new Error('A2A_OUTPUT_INVALID: linked file changed');
      const value = bytes.subarray(0, total);
      resolveUploadType(filename, value);
      parts.push({ filename, mediaType: mime, content: { $case: 'raw', value }, metadata: {} });
      remaining -= total;
    } finally { await file.close(); }
  }
  signal.throwIfAborted();
  return parts;
}
