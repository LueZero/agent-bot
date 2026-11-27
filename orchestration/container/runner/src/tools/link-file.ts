import fs from 'node:fs/promises';
import path from 'node:path';
import { Type } from '@earendil-works/pi-ai';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { FILE_ROOT, STORAGE_DOMAIN_ID } from '../config.js';
import { fileIdForPath, relativeFilePath, resolveStoragePath } from '../shared-storage.js';

export function makeLinkFileTool(storageUserId: string): ToolDefinition {
  return {
    name: 'link_file', label: 'Link file',
    description: 'Verify an existing completed file under the current user file root and return its portable preview/download marker. Use the exact user-relative path selected by the task or skill. This tool does not create, copy, move or choose files. Reproduce the returned file-card marker in your reply.',
    parameters: Type.Object({ path: Type.String({ description: 'Existing file path relative to the current user file root.' }) }),
    async execute(_id, input) {
      try {
        const relativePath = relativeFilePath((input as { path: string }).path);
        const absolute = await resolveStoragePath(FILE_ROOT, STORAGE_DOMAIN_ID, storageUserId, relativePath);
        const stat = await fs.stat(absolute);
        if (!stat.isFile()) throw new Error('Path does not identify a completed file');
        const fileRef = { storageDomainId: STORAGE_DOMAIN_ID, relativePath };
        const card = {
          name: path.posix.basename(relativePath), relativePath, sizeBytes: stat.size, fileRef,
          mimeType: ({ '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json', '.pdf': 'application/pdf', '.html': 'text/html', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' } as Record<string, string>)[path.extname(relativePath).toLowerCase()] ?? 'application/octet-stream',
          downloadPath: `/api/files/${fileIdForPath(relativePath, STORAGE_DOMAIN_ID)}`,
          previewByDefault: /\.(png|jpe?g|gif|webp)$/i.test(relativePath),
        };
        return { content: [{ type: 'text', text: '```file-card\n' + JSON.stringify(card) + '\n```' }], details: { fileRef } };
      } catch (error) {
        return { content: [{ type: 'text', text: `File could not be linked: ${String(error)}` }], details: { isError: true } };
      }
    },
  };
}
