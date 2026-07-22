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
    label: '讀取共享檔案',
    description:
      '讀取使用者上傳的檔案。path 使用訊息附件清單中的完整路徑；若不知道路徑，先呼叫 list_shared_files。' +
      '文字檔超過 200KB 時只回傳前 200KB。',
    parameters: Type.Object({
      path: Type.String({ description: '共享檔案的完整路徑。範例：/shared/user-id/report.txt' }),
    }),
    async execute(_id, params) {
      const p = params as { path: string };
      if (!p.path?.trim()) {
        return {
          content: [{ type: 'text' as const, text: '參數無效：缺少 path。範例：{"path":"/shared/user-id/report.txt"}' }],
          details: { isError: true },
        };
      }
      const absPath = path.isAbsolute(p.path)
        ? path.resolve(p.path)
        : path.resolve(userSharedDir, p.path);

      if (!absPath.startsWith(userSharedDir + path.sep) && absPath !== userSharedDir) {
        return { content: [{ type: 'text' as const, text: '拒絕存取：path 必須位於目前使用者的共享目錄內。' }], details: { isError: true } };
      }

      try {
        const stat = await fs.stat(absPath);
        if (stat.size > MAX_READ_BYTES) {
          const fh = await fs.open(absPath, 'r');
          const buf = Buffer.alloc(MAX_READ_BYTES);
          try { await fh.read(buf, 0, MAX_READ_BYTES, 0); } finally { await fh.close(); }
          return {
            content: [{ type: 'text' as const, text: `[檔案大小 ${fmtSize(stat.size)}，僅回傳前 200KB]\n${buf.toString('utf-8')}` }],
            details: {},
          };
        }
        const content = await fs.readFile(absPath, 'utf-8');
        return { content: [{ type: 'text' as const, text: content }], details: {} };
      } catch (err: any) {
        return { content: [{ type: 'text' as const, text: `讀取失敗：${err.message}` }], details: { isError: true } };
      }
    },
  };
}
