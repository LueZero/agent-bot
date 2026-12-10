import { sharedContainerPath, type FileService } from '../files/file-service.js';
import type { A2ARequest, DelegationArtifact } from '../types.js';
import { StreamFailure } from '../utils/sse.js';

/** Resolve completed files already in the common share. No Runner download or content copy. */
export async function receiveArtifacts(files: FileService, req: A2ARequest, _endpoint: string,
  paths: string[], remoteArtifacts: DelegationArtifact[] | undefined, signal: AbortSignal): Promise<DelegationArtifact[]> {
  const inputs = [...new Set(remoteArtifacts?.map(file => file.sourcePath) ?? paths)];
  if (inputs.length > 8) throw new StreamFailure('ARTIFACT_FAILED', 'At most eight artifacts may be returned');
  const userId = req.storageBinding?.storageUserId ?? req.forwardedUserId;
  if (!userId) throw new StreamFailure('ARTIFACT_FAILED', 'Storage owner is missing');
  const result: DelegationArtifact[] = [];
  for (const relative of inputs) {
    signal.throwIfAborted();
    const record = await files.describePath(relative, userId, true);
    const expected = remoteArtifacts?.find(file => file.sourcePath === relative)?.sha256;
    if (expected && expected !== record.sha256) throw new StreamFailure('ARTIFACT_FAILED', 'Artifact checksum mismatch');
    result.push({ fileId: record.fileId, originalName: record.originalName, mimeType: record.mimeType,
      sizeBytes: record.sizeBytes, sha256: record.sha256!, containerPath: sharedContainerPath(record.storagePath), sourcePath: record.relativePath! });
  }
  return result;
}
export function rewriteArtifactCards(text: string, _req: A2ARequest, artifacts: DelegationArtifact[]): string {
  return text.replace(/```file-card\s*\n([\s\S]*?)\n```/g, (block, json) => {
    try {
      const card = JSON.parse(json);
      const artifact = artifacts.find(file => file.sourcePath === card.relativePath);
      return artifact ? '```file-card\n' + JSON.stringify({ ...card, downloadPath: '/api/files/' + artifact.fileId }) + '\n```' : block;
    } catch { return block; }
  });
}
export function artifactCard(file: DelegationArtifact): string {
  return '```file-card\n' + JSON.stringify({
    name: file.originalName, relativePath: file.sourcePath, mimeType: file.mimeType,
    sizeBytes: file.sizeBytes, downloadPath: '/api/files/' + file.fileId,
  }) + '\n```';
}
export function artifactHandoff(_req: A2ARequest, artifacts: DelegationArtifact[]): string {
  if (!artifacts.length) return '';
  return '\n\n[Delivered artifacts]\nUse the returned file cards to present the files. For file tools, use relativePath from the card.\n'
    + artifacts.map(file => file.originalName + ': sha256=' + file.sha256 + '\n' + artifactCard(file)).join('\n');
}
