import path from 'node:path';
import { createHash } from 'node:crypto';
import { A2A_SHARED_SECRET, MAX_FILE_SIZE_BYTES } from '../config.js';
import { sharedContainerPath, type FileService } from '../files/file-service.js';
import { FilePolicyError } from '../files/file-policy.js';
import type { A2ARequest, DelegationArtifact } from '../types.js';
import { runnerAuthHeaders } from '../utils/runner-auth.js';
import { StreamFailure } from '../utils/sse.js';
import { fetchWithHeaderTimeout } from '../utils/request-lifecycle.js';
import { parsePolicy } from '../utils/execution-policy.js';

export async function receiveArtifacts(
  files: FileService,
  req: A2ARequest,
  endpoint: string,
  paths: string[],
  remoteArtifacts: DelegationArtifact[] | undefined,
  signal: AbortSignal,
): Promise<DelegationArtifact[]> {
  const artifacts: DelegationArtifact[] = [];
  const inputs = remoteArtifacts ?? paths.map(sourcePath => ({ sourcePath, fileId: '' }));
  if (inputs.length > 8) throw new StreamFailure('ARTIFACT_FAILED', 'At most eight artifacts may be returned per delegation');
  for (const input of inputs) {
    const relative = input.sourcePath.replace(/\\/g, '/');
    if (!relative || relative.startsWith('/') || /^[A-Za-z]:/.test(relative)
      || relative.split('/').some(part => part === '..' || !part)) {
      throw new StreamFailure('ARTIFACT_FAILED', 'Artifact must be an exact workspace-relative file path');
    }
    const headers = remoteArtifacts
      ? { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': req.forwardedUserId! }
      : runnerAuthHeaders();
    const url = remoteArtifacts
      ? `${endpoint}/api/files/${encodeURIComponent(input.fileId)}`
      : `${endpoint}/sessions/${req.childSessionId}/workspace/${relative.split('/').map(encodeURIComponent).join('/')}`;
    const response = await fetchWithHeaderTimeout(url, { headers, size: MAX_FILE_SIZE_BYTES }, signal, req.executionPolicy ? parsePolicy(req.executionPolicy).connectTimeoutMs : undefined);
    if (!response.ok) throw new StreamFailure('ARTIFACT_FAILED', `Artifact download failed: HTTP ${response.status} (${relative})`);
    const buffer = Buffer.from(await response.arrayBuffer());
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    if ('sha256' in input && input.sha256 !== sha256) throw new StreamFailure('ARTIFACT_FAILED', `Artifact checksum mismatch: ${relative}`);
    const record = await files.saveFile({
      buffer,
      originalName: 'originalName' in input ? String(input.originalName) : path.posix.basename(relative),
      mimeType: response.headers.get('content-type') ?? 'application/octet-stream',
      uploadedBy: req.forwardedUserId!,
      accessSessions: [req.fromSessionId, req.childSessionId!],
      sessionBound: true,
      source: { sessionId: req.childSessionId!, runId: req.runId!, agentId: req.toAgentId, path: relative },
    }).catch((error: unknown) => {
      if (error instanceof FilePolicyError) throw new StreamFailure('ARTIFACT_FAILED', `${error.message} (${relative})`);
      throw error;
    });
    artifacts.push({
      fileId: record.fileId, originalName: record.originalName, mimeType: record.mimeType,
      sizeBytes: record.sizeBytes, sha256, containerPath: sharedContainerPath(record.storagePath), sourcePath: relative,
    });
  }
  return artifacts;
}

export function rewriteArtifactCards(text: string, req: A2ARequest, artifacts: DelegationArtifact[]): string {
  return text.replace(/```file-card\s*\n([\s\S]*?)\n```/g, (block: string, json: string) => {
    let card: Record<string, unknown>;
    try {
      card = JSON.parse(json);
    } catch {
      console.warn('[artifacts] Unable to rewrite an invalid file-card');
      return block;
    }
    if (!card || typeof card.relativePath !== 'string') return block;
    const file = artifacts.find(artifact => artifact.sourcePath === String(card.relativePath).replace(/\\/g, '/'));
    if (!file) return block;
    return '```file-card\n' + JSON.stringify({
      ...card, downloadPath: `/api/sessions/${encodeURIComponent(req.fromSessionId)}/files/${encodeURIComponent(file.fileId)}`,
    }) + '\n```';
  });
}

export function artifactHandoff(req: A2ARequest, artifacts: DelegationArtifact[]): string {
  if (!artifacts.length) return '';
  return '\n\n[Delivered artifacts]\n' + artifacts.map(file => {
    const downloadPath = `/api/sessions/${encodeURIComponent(req.fromSessionId)}/files/${encodeURIComponent(file.fileId)}`;
    return `${file.originalName}: fileId=${file.fileId}; read_shared_file path=${file.containerPath}; sha256=${file.sha256}\n`
      + '```file-card\n' + JSON.stringify({
        name: file.originalName, relativePath: file.sourcePath, mimeType: file.mimeType,
        sizeBytes: file.sizeBytes, downloadPath,
      }) + '\n```';
  }).join('\n');
}
