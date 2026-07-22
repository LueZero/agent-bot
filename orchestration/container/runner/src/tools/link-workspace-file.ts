/**
 * 自訂工具：link_workspace_file
 *
 * AI 依 skill 或專案規範產出檔案後呼叫此工具，取得一段可嵌入回覆文字的 Markdown 標記。
 * 前台的 ReactMarkdown 自訂 renderer 會將該標記渲染為可預覽 / 下載的檔案卡片。
 *
 * 此設計的好處：
 *   - 標記直接寫入 JSONL 對話歷史 → 頁面重整後仍可還原檔案卡片
 *   - 不依賴 in-memory SSE state
 *
 * AI 工作流程：
 *   1. 依 skill / AGENTS.md / 專案規範，以可用檔案工具寫入指定產出區
 *   2. link_workspace_file(path) → 取得嵌入標記
 *   3. 在回覆文字中「原樣」包含該標記
 */
import fs from 'fs/promises';
import path from 'path';
import { Type } from '@earendil-works/pi-ai';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { AGENT_ID } from '../config.js';
import { userWorkspaceDir } from '../session-manager.js';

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

export function makeLinkWorkspaceFileTool(userId: string, sessionId: string): ToolDefinition {
  const userWsDir = userWorkspaceDir(userId);

  return {
    name: 'link_workspace_file',
    label: '插入檔案連結',
    description: [
      '將 workspace 中已存在的檔案轉成顯示標記和下載連結，讓使用者可在聊天室直接預覽或下載。',
      '此工具不建立、修改或搬移檔案，也不決定成果的寫入位置。不得為了呼叫本工具而額外建立檔案。',
      '',
      '使用方式：',
      '  1. 只有使用者需要取得既有檔案，或任務明確要求可下載成果時才呼叫。',
      '  2. 傳入該既有檔案相對於 workspace 的路徑。',
      '  3. 將工具返回的 ```file-card 標記「原樣」貼入回覆，不得修改或省略。',
      '',
      '範例（實際路徑由 skill 或專案規範決定）：',
      '  link_workspace_file("designated-output/report.md")',
      '  （回覆文字中包含 link_workspace_file 回傳的完整標記）',
    ].join('\n'),
    parameters: Type.Object({
      path: Type.String({
        description: '相對於 workspace 的檔案路徑，例如 output/report.md',
      }),
    }),

    async execute(_id, params, _signal, _onUpdate) {
      const p = params as { path: string };
      const relPath = p.path.replace(/\\/g, '/').replace(/^\/+/, '');

      // 路徑安全
      if (relPath.includes('..') || path.isAbsolute(relPath)) {
        return {
          content: [{ type: 'text' as const, text: '錯誤：路徑含有非法字元。' }],
          details: { isError: true },
        };
      }

      const absPath = path.resolve(userWsDir, relPath);
      if (!absPath.startsWith(path.resolve(userWsDir) + path.sep) && absPath !== path.resolve(userWsDir)) {
        return {
          content: [{ type: 'text' as const, text: '錯誤：路徑超出 workspace 範圍。' }],
          details: { isError: true },
        };
      }

      // 檢查檔案存在
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(absPath);
      } catch {
        return {
          content: [{ type: 'text' as const, text: `錯誤：找不到檔案 ${relPath}，請確認檔案已由對應 skill 或可用檔案工具寫入 workspace。` }],
          details: { isError: true },
        };
      }

      const ext = path.extname(absPath).toLowerCase();
      const mimeType = MIME_MAP[ext] ?? 'application/octet-stream';
      const name = path.basename(absPath);

      // 下載路徑（經由 orchestrator /api/sessions/:id/workspace/ 路由）
      const encodedRel = relPath.split('/').map(encodeURIComponent).join('/');
      const downloadPath = `/api/sessions/${encodeURIComponent(sessionId)}/workspace/${encodedRel}?agentId=${encodeURIComponent(AGENT_ID)}`;

      // 產生嵌入標記（前台 ReactMarkdown file-card renderer 使用）
      const cardJson = JSON.stringify({
        name,
        relativePath: relPath,
        mimeType,
        sizeBytes: stat.size,
        downloadPath,   // 前台 FileCard 可直接用此路徑下載
      });

      const marker = `\`\`\`file-card\n${cardJson}\n\`\`\``;
      const mdLink = `[${name}](${downloadPath})`;

      return {
        content: [{
          type: 'text' as const,
          text: [
            `✅ 檔案標記已產生：${name} (${mimeType}, ${(stat.size / 1024).toFixed(1)} KB)`,
            `下載路徑：${downloadPath}`,
            '',
            '請在你的回覆中「原樣」貼上以下標記（不要修改 JSON 內容）：',
            '',
            marker,
            '',
            `或若只需純文字連結，可用：${mdLink}`,
          ].join('\n'),
        }],
        details: {},
      };
    },
  };
}
