/**
 * 自訂工具：list_shared_files
 *
 * 列出使用者已上傳到共享目錄（/shared/<userId>/）的所有檔案。
 * makeListSharedFilesTool(userId) 為每個 session 建立帶 userId 限制的工具實例。
 */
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
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...await scanDir(abs));
    } else if (entry.isFile()) {
      try {
        const stat = await fs.stat(abs);
        results.push({ path: abs, size: stat.size });
      } catch { /* skip unreadable */ }
    }
  }
  return results;
}

export function makeListSharedFilesTool(userId: string): ToolDefinition {
  const safe = userId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'anonymous';
  const userSharedDir = path.resolve(path.join(SHARED_DIR, safe));

  return {
    name: 'list_shared_files',
    label: '列出上傳檔案',
    description: '列出使用者已上傳的所有共享檔案，回傳完整路徑與大小。想查看使用者是否有上傳檔案時，優先呼叫此工具，再用 read_shared_file 讀取內容。',
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate) {
      const files = await scanDir(userSharedDir);
      if (files.length === 0) {
        return {
          content: [{ type: 'text' as const, text: '目前沒有任何上傳檔案。' }],
          details: {},
        };
      }
      const lines = files.map(f => `${f.path}  (${fmtSize(f.size)})`);
      return {
        content: [{ type: 'text' as const, text: `已上傳檔案（${files.length} 個）：\n${lines.join('\n')}` }],
        details: {},
      };
    },
  };
}
