import { createHash, randomUUID } from 'node:crypto';
import type { AgentCard, Artifact, Part } from '@a2a-js/sdk';
import { MAX_FILE_SIZE_BYTES } from '../config.js';
import { resolveUploadType } from '../files/file-policy.js';
import { sharedContainerPath, type FileService } from '../files/file-service.js';
import { relativeFilePath } from '../files/shared-storage.js';
import type { DelegationArtifact } from '../types.js';
import { StreamFailure } from '../utils/sse.js';
import { boundedResponse } from './card.js';

const fileLimit = 8;
const byteLimit = Number.isSafeInteger(MAX_FILE_SIZE_BYTES) ? Math.max(0, Math.min(MAX_FILE_SIZE_BYTES, 32 * 1024 * 1024)) : 0;
const textLimit = 1024 * 1024;
const wireLimit = 8 * 1024 * 1024;
const opaque = 'application/octet-stream';
// One default extension per supported MIME type for Parts that omit their optional filename.
const extensions = new Map('txt md csv tsv json ndjson xml yaml html css pdf rtf doc docx xls xlsx ppt pptx odt ods odp jpg png gif webp bmp tif svg ico mp3 wav mp4 webm zip tar gz 7z bin'
  .split(' ').map(ext => [resolveUploadType(`output.${ext}`, Buffer.alloc(0)), ext]));

const invalid = (message: string) => new StreamFailure('ARTIFACT_FAILED', message);
function matchesMode(mode: string, type: string): boolean {
  const value = mode.toLowerCase();
  return value === type || value === '*/*' || value === type.split('/')[0] + '/*';
}

export function isServiceCredential(card: AgentCard, name: string): boolean {
  const scheme = card.securitySchemes[name]?.scheme;
  return scheme?.$case === 'apiKeySecurityScheme' && scheme.value.location === 'header'
    && scheme.value.name.toLowerCase() === 'x-a2a-secret';
}

export function supportsSecurity(card: AgentCard, requirements: AgentCard['securityRequirements'], anonymous: boolean): boolean {
  return !requirements.length || requirements.some(option => Object.entries(option.schemes).every(([name, scopes]) =>
    !anonymous && isServiceCredential(card, name) && !scopes.list.length));
}

export function standardOutputModes(card: AgentCard, files: boolean, inputTypes: string[], anonymous: boolean): string[] {
  const supported = files ? [...extensions.keys()] : ['text/plain', 'application/json'];
  const accepts = (modes: string[]) => inputTypes.every(type => modes.some(mode => matchesMode(mode, type)));
  const skills = card.skills.filter(skill => supportsSecurity(card, skill.securityRequirements, anonymous)
    && accepts(skill.inputModes.length ? skill.inputModes : card.defaultInputModes));
  if (card.skills.length ? !skills.length : !accepts(card.defaultInputModes))
    throw new StreamFailure(inputTypes.length > 1 ? 'ATTACHMENT_UNSUPPORTED' : 'TARGET_INCOMPATIBLE',
      'No accessible Agent Card input mode accepts this message');
  const advertised = skills.length ? skills.flatMap(s => s.outputModes.length ? s.outputModes : card.defaultOutputModes) : card.defaultOutputModes;
  const modes = supported.filter(type => !advertised.length || advertised.some(mode => matchesMode(mode, type)));
  if (!modes.length) throw new StreamFailure('TARGET_INCOMPATIBLE', 'No supported Agent Card output mode');
  return modes;
}

/** Cap the decoded HTTP body before the SDK buffers JSON/SSE and expands inline base64. */
export function boundedOutputResponse(response: Response): Response {
  return boundedResponse(response, wireLimit, () => invalid('Remote A2A response exceeds the output limit'));
}

type FilePart = Pick<Part, 'filename' | 'mediaType'> & { content: { $case: 'raw'; value: Buffer } | { $case: 'url'; value: string } };
type Parts = { files: FilePart[]; text: string };
const empty = (): Parts => ({ files: [], text: '' });

export function splitParts(parts: Part[]): Parts {
  const output = empty();
  for (const { content, filename, mediaType } of parts) {
    if (content?.$case === 'url' || content?.$case === 'raw') {
      if (output.files.length >= fileLimit || filename.length > 255 || mediaType.length > 255
        || (content.$case === 'url' ? content.value.length > 16_384 : content.value.byteLength > byteLimit))
        throw invalid('Remote output file exceeds the delivery limits');
      output.files.push({ content, filename, mediaType });
    } else if (content?.$case === 'text' || content?.$case === 'data') {
      output.text += content.$case === 'text' ? content.value : JSON.stringify(content.value);
      if (output.text.length > textLimit) throw invalid('Remote output text exceeds the delivery limit');
    }
  }
  return output;
}

function sameFiles(a: FilePart[], b: FilePart[]): boolean {
  return a.length === b.length && a.every((x, i) => {
    const y = b[i];
    return x.filename === y.filename && x.mediaType === y.mediaType && (x.content.$case === 'url'
      ? y.content.$case === 'url' && x.content.value === y.content.value
      : y.content.$case === 'raw' && Buffer.compare(x.content.value, y.content.value) === 0);
  });
}

const sameParts = (a: Parts, b: Parts) => a.text === b.text && sameFiles(a.files, b.files);

/** A2A append adds Parts, not bytes within a Part. A populated Task snapshot is authoritative. */
export class StandardOutputs {
  private readonly artifacts = new Map<string, { parts: Parts; finalChunk?: Parts }>();

  snapshot(artifacts: Artifact[]): void {
    // The SDK represents an omitted optional artifacts list as []. A status-only Task does not retract chunks.
    if (!artifacts.length) return;
    const previous = new Map(this.artifacts);
    this.artifacts.clear();
    for (const artifact of artifacts) {
      if (this.artifacts.has(artifact.artifactId)) throw invalid('Duplicate artifact identity in the Task snapshot');
      this.update(artifact, false, false);
      const current = this.artifacts.get(artifact.artifactId)!;
      const old = previous.get(artifact.artifactId);
      if (old?.finalChunk && sameParts(old.parts, current.parts)) current.finalChunk = old.finalChunk;
    }
  }

  update(artifact: Pick<Artifact, 'artifactId' | 'parts'> | undefined, append: boolean, final: boolean): void {
    if (!artifact?.artifactId || artifact.artifactId.length > 256) throw invalid('Remote artifact has no valid identity');
    const delta = splitParts(artifact.parts);
    const previous = this.artifacts.get(artifact.artifactId);
    if (append && previous?.finalChunk) {
      if (final && sameParts(previous.finalChunk, delta)) return;
      throw invalid('Remote artifact appended after its final chunk');
    }
    const parts = append && previous
      ? { text: previous.parts.text + delta.text, files: [...previous.parts.files, ...delta.files] } : delta;
    this.artifacts.set(artifact.artifactId, { parts, finalChunk: final ? delta : undefined });
    this.contents();
  }

  contents(): Parts {
    const result = empty();
    let bytes = 0;
    if (this.artifacts.size > 256) throw invalid('Too many remote artifacts');
    for (const { parts } of this.artifacts.values()) {
      result.text += parts.text;
      result.files.push(...parts.files);
      for (const { content } of parts.files) if (content.$case === 'raw') bytes += content.value.byteLength;
      if (result.text.length > textLimit || result.files.length > fileLimit || bytes > byteLimit)
        throw invalid('Remote output exceeds the delivery limits');
    }
    return result;
  }
}

function filenameFor(part: FilePart, modes: string[], httpType?: string): string {
  const media = part.mediaType.split(';', 1)[0].trim().toLowerCase();
  const preferred = media && media !== opaque ? media : httpType || opaque;
  const name = part.filename || `attachment.${extensions.get(preferred) ?? 'bin'}`;
  if (name.startsWith('.') || name !== name.trim() || /[<>:"/\\|?*`\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(name)
    || /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\s*\.|$)/i.test(name)
    || /[. ]$/.test(name) || Buffer.byteLength(name) > 240) throw invalid('Remote output has an unsafe filename');
  relativeFilePath(name);
  const type = resolveUploadType(name, Buffer.alloc(0));
  if (media && media !== opaque && media !== type) throw invalid('Remote output media type does not match the filename');
  if (httpType && httpType !== opaque && httpType !== type) throw invalid('Downloaded media type does not match the output filename');
  if (!modes.includes(type) && !(modes.includes(opaque) && (!media || media === opaque))) throw invalid('Remote output file type was not negotiated');
  return name;
}

async function download(part: FilePart, value: string, origin: string, modes: string[], remaining: number, signal: AbortSignal) {
  // Validate a supplied filename before network access. A nameless URL can instead use the HTTP MIME type.
  if (part.filename) filenameFor(part, modes);
  const url = URL.canParse(value) ? new URL(value) : undefined;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!url || !authority || authority.includes('@') || url.origin !== origin || url.username || url.password
    || /[\\#\x00-\x20\x7f]/.test(value))
    throw invalid('Remote output URL must be on the configured Agent Card origin without credentials or fragment');
  const response = await fetch(url, { signal, redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer' });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    if (response.status !== 200 || !response.body) throw invalid(`Remote output download returned HTTP ${response.status}`);
    const declared = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    const name = filenameFor(part, modes, declared);
    if (Number(response.headers.get('content-length')) > remaining) throw invalid('Remote output exceeds the download limit');
    reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { name, bytes: Buffer.concat(chunks, size) };
      size += value.byteLength;
      if (size > remaining) throw invalid('Remote output exceeds the download limit');
      chunks.push(value);
    }
  } finally {
    if (reader) { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
    else await response.body?.cancel().catch(() => undefined);
  }
}

/** Fetch and validate the entire completed handoff before publishing any receiver-owned files. */
export async function importStandardOutputs(parts: FilePart[], files: FileService | undefined, owner: string | undefined,
  cardUrl: string, modes: string[], signal: AbortSignal): Promise<DelegationArtifact[]> {
  if (!files || !owner) throw invalid('Output file storage or its authenticated owner is unavailable');
  if (parts.length > fileLimit) throw invalid('Too many output files');
  const transfer = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const prepared: Array<{ name: string; bytes: Buffer }> = [];
  const saved: DelegationArtifact[] = [];
  try {
    let remaining = byteLimit;
    for (const part of parts) {
      transfer.throwIfAborted();
      const { name, bytes } = part.content.$case === 'raw' ? { name: filenameFor(part, modes),
        bytes: Buffer.from(part.content.value.buffer, part.content.value.byteOffset, part.content.value.byteLength) }
        : await download(part, part.content.value, new URL(cardUrl).origin, modes, remaining, transfer);
      remaining -= bytes.byteLength;
      if (remaining < 0) throw invalid('Remote output exceeds the download limit');
      resolveUploadType(name, bytes);
      prepared.push({ name, bytes });
    }
    for (const { name, bytes } of prepared) {
      transfer.throwIfAborted();
      const record = await files.saveFile({ uploadedBy: owner, originalName: name, relativePath: `a2a-imports/${randomUUID()}/${name}`,
        buffer: bytes, overwrite: false });
      saved.push({ originalName: record.originalName, fileId: record.fileId, mimeType: record.mimeType,
        sourcePath: record.relativePath!, containerPath: sharedContainerPath(record.storagePath), sizeBytes: record.sizeBytes,
        sha256: createHash('sha256').update(bytes).digest('hex') });
    }
    transfer.throwIfAborted();
    return saved;
  } catch (error) {
    await Promise.all(saved.map(file => files.deleteFile(file.fileId, owner)));
    signal.throwIfAborted();
    if (error instanceof StreamFailure) throw error;
    // Transport errors may contain signed URLs; do not copy them into run logs or handoffs.
    throw invalid(transfer.aborted ? 'Remote output delivery timed out' : 'Unable to import the remote output file under the receiver’s file policy');
  }
}
