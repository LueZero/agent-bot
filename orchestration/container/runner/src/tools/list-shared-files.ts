/** List files uploaded by the current user. */
import fs from 'fs/promises';
import path from 'path';
import { Type } from '@earendil-works/pi-ai';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { SHARED_DIR } from '../config.js';

function fmtSize(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(1)} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function scanDir(dir: string): Promise<Array<{ path: string; size: number }>> {
  const results: Array<{ path: string; size: number }> = [];
  let entries: import('fs').Dirent[];
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return results; }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...await scanDir(abs));
    else if (entry.isFile()) {
      try { results.push({ path: abs, size: (await fs.stat(abs)).size }); } catch { /* skip unreadable */ }
    }
  }
  return results;
}

export function makeListSharedFilesTool(userId: string): ToolDefinition {
  const safe = userId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'anonymous';
  const userSharedDir = path.resolve(path.join(SHARED_DIR, safe));

  return {
    name: 'list_shared_files',
    label: '列出共享檔案',
    description: '列出目前使用者上傳的所有共享檔案，回傳完整路徑與大小。不知道附件路徑時先呼叫此工具，再用 read_shared_file 讀取。',
    parameters: Type.Object({}),
    async execute() {
      const files = await scanDir(userSharedDir);
      if (files.length === 0) {
        return { content: [{ type: 'text' as const, text: '目前沒有可用的共享檔案。' }], details: {} };
      }
      const lines = files.map(f => `${f.path}  (${fmtSize(f.size)})`);
      return { content: [{ type: 'text' as const, text: `找到 ${files.length} 個共享檔案：\n${lines.join('\n')}` }], details: {} };
    },
  };
}
