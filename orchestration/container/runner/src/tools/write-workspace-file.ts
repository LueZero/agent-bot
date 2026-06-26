/**
 * 自訂工具：write_workspace_file
 *
 * 讓 AI 將文字或二進位內容寫入 workspace 目錄（按 userId 隔離），
 * 前台收到 file_created SSE 事件後，在聊天中插入可預覽 / 下載的檔案卡片。
 *
 * 安全：
 *   - 路徑沙盒：只允許寫入 WORKSPACE_BASE/<userId>/ 下
 *   - 大小限制：10 MB
 *   - 禁止路徑穿越（..、絕對路徑）
 */
import fs from 'fs/promises';
import path from 'path';
import { Type } from '@earendil-works/pi-ai';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { userWorkspaceDir } from '../session-manager.js';

const MAX_WRITE_BYTES = 10 * 1024 * 1024; // 10 MB

const MIME_MAP: Record<string, string> = {
  '.txt':   'text/plain',
  '.md':    'text/markdown',
  '.csv':   'text/csv',
  '.json':  'application/json',
  '.html':  'text/html',
  '.xml':   'application/xml',
  '.yaml':  'text/yaml',
  '.yml':   'text/yaml',
  '.toml':  'text/plain',
  '.ini':   'text/plain',
  '.log':   'text/plain',
  '.png':   'image/png',
  '.jpg':   'image/jpeg',
  '.jpeg':  'image/jpeg',
  '.gif':   'image/gif',
  '.webp':  'image/webp',
  '.svg':   'image/svg+xml',
  '.pdf':   'application/pdf',
  '.py':    'text/x-python',
  '.ts':    'text/typescript',
  '.tsx':   'text/typescript',
  '.js':    'text/javascript',
  '.jsx':   'text/javascript',
  '.sh':    'text/x-shellscript',
  '.bash':  'text/x-shellscript',
  '.sql':   'text/x-sql',
  '.css':   'text/css',
  '.scss':  'text/x-scss',
  '.go':    'text/x-go',
  '.rs':    'text/x-rust',
  '.java':  'text/x-java',
  '.c':     'text/x-c',
  '.cpp':   'text/x-c++',
  '.h':     'text/x-c',
  '.zip':   'application/zip',
  '.tar':   'application/x-tar',
  '.gz':    'application/gzip',
};

/** 工具返回給前台的結構（嵌在 content[0].text 的 JSON 裡） */
export interface FileCreatedMeta {
  __fileCreated: true;
  name: string;
  relativePath: string;
  mimeType: string;
  sizeBytes: number;
}

export function makeWriteWorkspaceFileTool(userId: string): ToolDefinition {
  const userWsDir = userWorkspaceDir(userId);
  return {
  name: 'write_workspace_file',
  label: '寫入工作區檔案',
  description: [
    '將文字或二進位內容寫入 workspace 目錄，完成後前台可預覽或下載。',
    '',
    '⚠️ 寫入完成後，必須接著呼叫 link_workspace_file(path) 取得顯示標記，',
    '   並將標記原樣複製到回覆文字中，讓使用者在聊天室看到檔案卡片。',
    '',
    '用法：',
    '  • 文字檔（.md / .txt / .json / .py / .ts …）：content 填 UTF-8 字串。',
    '  • 二進位（.png / .jpg / .pdf …）：content 填 Base64 字串，encoding 設 "base64"。',
    '',
    '路徑規則：',
    '  • path 使用相對路徑，例如 "output/report.md" 或 "charts/revenue.png"。',
    '  • 目錄不存在時自動建立。',
    '  • 禁止路徑穿越（不得含 ".." 或以 "/" 開頭）。',
  ].join('\n'),
  parameters: Type.Object({
    path: Type.String({
      description: '相對於 workspace 的路徑，例如 output/report.md',
    }),
    content: Type.String({
      description: '檔案內容（文字或 Base64 字串）',
    }),
    encoding: Type.Optional(
      Type.Union(
        [Type.Literal('utf8'), Type.Literal('base64')],
        { description: '編碼：utf8（預設）或 base64（二進位圖片 / PDF 等）' },
      ),
    ),
    overwrite: Type.Optional(
      Type.Boolean({ description: '是否覆寫已存在的檔案，預設 true' }),
    ),
  }),

  async execute(_id, params, _signal, _onUpdate) {
    const p = params as {
      path: string;
      content: string;
      encoding?: 'utf8' | 'base64';
      overwrite?: boolean;
    };

    const encoding: BufferEncoding = p.encoding === 'base64' ? 'base64' : 'utf8';
    const overwrite = p.overwrite !== false;

    // ── 路徑安全 ─────────────────────────────────────────────────────────────
    // 正規化：移除前導斜線、統一路徑分隔符
    const relPath = p.path.replace(/\\/g, '/').replace(/^\/+/, '');

    // 禁止路徑穿越
    if (relPath.includes('..') || path.isAbsolute(relPath)) {
      return {
        content: [{ type: 'text' as const, text: '錯誤：路徑含有非法字元（".." 或絕對路徑），請使用相對路徑。' }],
        details: { isError: true },
      };
    }

    const absPath = path.resolve(userWsDir, relPath);
    const workspaceBase = path.resolve(userWsDir);

    // 確保最終路徑在使用者的 workspace 內
    if (!absPath.startsWith(workspaceBase + path.sep) && absPath !== workspaceBase) {
      return {
        content: [{ type: 'text' as const, text: '錯誤：路徑超出 workspace 範圍。' }],
        details: { isError: true },
      };
    }

    // ── 大小限制 ─────────────────────────────────────────────────────────────
    const buf = Buffer.from(p.content, encoding);
    if (buf.length > MAX_WRITE_BYTES) {
      return {
        content: [{
          type: 'text' as const,
          text: `錯誤：檔案過大 (${(buf.length / 1024 / 1024).toFixed(2)} MB)，上限 10 MB。`,
        }],
        details: { isError: true },
      };
    }

    // ── 寫入 ─────────────────────────────────────────────────────────────────
    await fs.mkdir(path.dirname(absPath), { recursive: true });

    if (!overwrite) {
      try {
        await fs.access(absPath);
        return {
          content: [{
            type: 'text' as const,
            text: `錯誤：檔案已存在：${relPath}。請設 overwrite: true 或使用其他路徑。`,
          }],
          details: { isError: true },
        };
      } catch { /* 不存在，繼續寫入 */ }
    }

    await fs.writeFile(absPath, buf);
    const stat = await fs.stat(absPath);

    const ext = path.extname(absPath).toLowerCase();
    const mimeType = MIME_MAP[ext] ?? 'application/octet-stream';
    const name = path.basename(absPath);

    const meta: FileCreatedMeta = {
      __fileCreated: true,
      name,
      relativePath: relPath,
      mimeType,
      sizeBytes: stat.size,
    };

    // 產生前台 file-card block（讓 AI 直接貼進回覆文字）
    const cardJson = JSON.stringify({ name, relativePath: relPath, mimeType, sizeBytes: stat.size });
    const cardBlock = `\`\`\`file-card\n${cardJson}\n\`\`\``;

    return {
      content: [{
        type: 'text' as const,
        text: [
          JSON.stringify(meta),
          '',
          '✅ 檔案寫入成功。請在你的回覆中「原樣」貼上以下標記，讓使用者可以預覽或下載：',
          '',
          cardBlock,
        ].join('\n'),
      }],
      details: {},
    };
  },
  };  // end ToolDefinition
}     // end makeWriteWorkspaceFileTool
