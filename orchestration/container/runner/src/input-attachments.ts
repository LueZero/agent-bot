import { A2A_SHARED_SECRET, FILE_ROOT, ORCHESTRATOR_URL, STORAGE_DOMAIN_ID } from './config.js';
import { resolveFileReferences, type FileReference, type StorageBinding } from './shared-storage.js';

export interface ToolAttachment {
  fileId: string;
  containerPath: string;
  originalName: string;
  mimeType: string;
  fileRef?: FileReference & { toolGrant?: string };
  storageUserId?: string;
}

export async function resolveInputAttachments(binding: StorageBinding | undefined, inputs: unknown): Promise<ToolAttachment[]> {
  const files = await resolveFileReferences(FILE_ROOT, STORAGE_DOMAIN_ID, binding, inputs);
  return files.map((file, index) => {
    const grant: unknown = Array.isArray(inputs) ? inputs[index]?.toolGrant : undefined;
    return typeof grant === 'string' && binding
      ? { ...file, storageUserId: binding.storageUserId, fileRef: { ...file.fileRef, toolGrant: grant } } : file;
  });
}

export async function getAttachmentDownloadUrl(current: ToolAttachment[], fileId: string, signal?: AbortSignal): Promise<string> {
  const file = current.find(item => item.fileId === fileId);
  if (!file?.fileRef?.toolGrant || !file.storageUserId) throw new Error('No publication grant for this attachment; select it in this run and have the administrator verify ORCHESTRATOR_BASE_URL.');
  const expires = Number(file.fileRef.toolGrant.split('.', 1)[0]);
  const remaining = expires - Date.now();
  if (!Number.isSafeInteger(expires) || remaining <= 0) throw new Error('The publication grant for this attachment expired.');
  const deadline = AbortSignal.timeout(Math.min(remaining, 2_147_483_647));
  const response = await fetch(`${ORCHESTRATOR_URL.replace(/\/+$/, '')}/api/files/${encodeURIComponent(fileId)}/tool-download`, {
    method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    headers: { 'Content-Type': 'application/json', 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': file.storageUserId },
    body: JSON.stringify({ grant: file.fileRef.toolGrant }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Attachment publisher refused the request (HTTP ${response.status}).`);
  }
  const data = await response.json() as { url?: unknown } | null;
  const url = typeof data?.url === 'string' && URL.canParse(data.url) ? new URL(data.url) : undefined;
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash
      || !url.pathname.endsWith('/api/attachment-download') || !/^\?ticket=[\w-]+$/.test(url.search))
    throw new Error('Attachment publisher returned an invalid download URL.');
  return url.href;
}
