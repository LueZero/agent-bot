/** Read a user-uploaded file within that user's shared directory. */
import fs from 'fs/promises';
import path from 'path';
import { Type } from '@earendil-works/pi-ai';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { SHARED_DIR } from '../config.js';

const MAX_READ_BYTES = 200 * 1024;

function fmtSize(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(1)} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function makeReadSharedFileTool(userId: string): ToolDefinition {
  const safe = userId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'anonymous';
  const userSharedDir = path.resolve(path.join(SHARED_DIR, safe));

  return {
    name: 'read_shared_file',
    label: 'Read shared file',
    description:
      'Reads a user-uploaded file from the exact shared-file path included in the current message or delegated attachment block. ' +
      'Text files larger than 200 KB are truncated to the first 200 KB.',
    parameters: Type.Object({
      path: Type.String({ description: 'Exact shared-file path, for example /shared/user-id/report.txt.' }),
    }),
    async execute(_id, params) {
      const p = params as { path: string };
      if (!p.path?.trim()) {
        return {
          content: [{ type: 'text' as const, text: 'Path is required, for example {"path":"/shared/user-id/report.txt"}.' }],
          details: { isError: true },
        };
      }
      const absPath = path.isAbsolute(p.path)
        ? path.resolve(p.path)
        : path.resolve(userSharedDir, p.path);

      if (!absPath.startsWith(userSharedDir + path.sep) && absPath !== userSharedDir) {
        return { content: [{ type: 'text' as const, text: 'Access denied: path must be inside the current user shared directory.' }], details: { isError: true } };
      }

      try {
        const stat = await fs.stat(absPath);
        if (stat.size > MAX_READ_BYTES) {
          const fh = await fs.open(absPath, 'r');
          const buf = Buffer.alloc(MAX_READ_BYTES);
          try { await fh.read(buf, 0, MAX_READ_BYTES, 0); } finally { await fh.close(); }
          return {
            content: [{ type: 'text' as const, text: `[File size: ${fmtSize(stat.size)}; returning the first 200 KB only]\n${buf.toString('utf-8')}` }],
            details: {},
          };
        }
        const content = await fs.readFile(absPath, 'utf-8');
        return { content: [{ type: 'text' as const, text: content }], details: {} };
      } catch (err: any) {
        return { content: [{ type: 'text' as const, text: `File could not be read: ${err.message}` }], details: { isError: true } };
      }
    },
  };
}
