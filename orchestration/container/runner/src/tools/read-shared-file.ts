/**
 * 自訂工具：read_shared_file
 *
 * 讓 AI 讀取使用者上傳的共享檔案（/shared/<userId>/...）。
 * makeReadSharedFileTool(userId) 為每個 session 建立帶 userId 限制的工具實例。
 */
import fs from 'fs/promises';
import path from 'path';
import { Type } from '@earendil-works/pi-ai';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { SHARED_DIR } from '../config.js';

const MAX_READ_BYTES = 200 * 1024; // 200 KB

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
    label: '讀取上傳檔案',
    description: '讀取使用者附加的檔案內容。path 填訊息中的完整路徑，或先用 list_shared_files 取得路徑後再讀。文字格式可完整讀取，超過 200KB 只回傳前段。',
    parameters: Type.Object({
      path: Type.String({ description: '檔案完整路徑，例如訊息中列出的路徑' }),
    }),
    async execute(_id, params, _signal, _onUpdate) {
      const p = params as { path: string };
      const absPath = path.isAbsolute(p.path)
        ? path.resolve(p.path)
        : path.resolve(userSharedDir, p.path);

      // 路徑沙盒：只允許存取 /shared/<userId>/ 下的檔案
      if (!absPath.startsWith(userSharedDir + path.sep) && absPath !== userSharedDir) {
        return { content: [{ type: 'text' as const, text: '無存取權限：路徑超出允許範圍。' }], details: { isError: true } };
      }

      try {
        const stat = await fs.stat(absPath);
        if (stat.size > MAX_READ_BYTES) {
          const fh = await fs.open(absPath, 'r');
          const buf = Buffer.alloc(MAX_READ_BYTES);
          await fh.read(buf, 0, MAX_READ_BYTES, 0);
          await fh.close();
          return {
            content: [{ type: 'text' as const, text: `[檔案過大（${fmtSize(stat.size)}），只回傳前 200KB]\n${buf.toString('utf-8')}` }],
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
