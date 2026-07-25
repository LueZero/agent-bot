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
import { userAgentDir } from '../workspace-layout.js';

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
  const userWsDir = userAgentDir(userId);

  return {
    name: 'link_workspace_file',
    label: 'Link workspace file',
    description: [
      'Creates a preview/download marker for a file that already exists in the current user workspace.',
      'This tool does not create, modify, move, or choose the location of a file. Never create or duplicate a file merely to call this tool.',
      'Call it only when the user needs an existing artifact as a preview or download. Pass its exact workspace-relative path and reproduce the returned file-card marker unchanged.',
    ].join('\n'),
    parameters: Type.Object({
      path: Type.String({
        description: 'Exact path relative to the workspace, for example output/report.md.',
      }),
    }),

    async execute(_id, params, _signal, _onUpdate) {
      const p = params as { path: string };
      const requestedPath = p.path?.trim();
      if (!requestedPath) {
        return {
          content: [{ type: 'text' as const, text: 'Path is required.' }],
          details: { isError: true },
        };
      }

      // 路徑安全
      const workspaceRoot = path.resolve(userWsDir);
      const normalizedInput = requestedPath.replace(/\\/g, '/');
      let relPath: string;
      if (path.isAbsolute(normalizedInput)) {
        const requestedAbsolutePath = path.resolve(normalizedInput);
        if (
          requestedAbsolutePath !== workspaceRoot
          && !requestedAbsolutePath.startsWith(workspaceRoot + path.sep)
        ) {
          return {
            content: [{ type: 'text' as const, text: 'Absolute path is outside the current user workspace.' }],
            details: { isError: true },
          };
        }
        relPath = path.relative(workspaceRoot, requestedAbsolutePath).split(path.sep).join('/');
      } else {
        relPath = normalizedInput.replace(/^\/+/, '');
      }
      if (!relPath || relPath.split('/').some(segment => segment === '..')) {
        return {
          content: [{ type: 'text' as const, text: 'Path must be workspace-relative and must not contain parent traversal.' }],
          details: { isError: true },
        };
      }

      const absPath = path.resolve(workspaceRoot, relPath);
      if (!absPath.startsWith(workspaceRoot + path.sep) && absPath !== workspaceRoot) {
        return {
          content: [{ type: 'text' as const, text: 'Path resolves outside the workspace.' }],
          details: { isError: true },
        };
      }

      // 檢查檔案存在
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(absPath);
      } catch {
        return {
          content: [{ type: 'text' as const, text: `File not found: ${relPath}. Confirm that the responsible workflow wrote it to this workspace path.` }],
          details: { isError: true },
        };
      }
      const [realWorkspaceDir, realFilePath] = await Promise.all([
        fs.realpath(userWsDir),
        fs.realpath(absPath),
      ]);
      if (
        realFilePath !== realWorkspaceDir
        && !realFilePath.startsWith(realWorkspaceDir + path.sep)
      ) {
        return {
          content: [{ type: 'text' as const, text: 'Agent source links cannot be published as workspace artifacts.' }],
          details: { isError: true },
        };
      }
      if (!stat.isFile()) {
        return {
          content: [{ type: 'text' as const, text: `Path is not a file: ${relPath}.` }],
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
        previewByDefault: mimeType.startsWith('image/'),
      });

      const marker = `\`\`\`file-card\n${cardJson}\n\`\`\``;
      const mdLink = `[${name}](${downloadPath})`;

      return {
        content: [{
          type: 'text' as const,
          text: [
            `Created a file marker for ${name} (${mimeType}, ${(stat.size / 1024).toFixed(1)} KB).`,
            `Download path: ${downloadPath}`,
            '',
            'Reproduce the following marker unchanged in the user-facing response:',
            '',
            marker,
            '',
            `Plain Markdown link alternative: ${mdLink}`,
          ].join('\n'),
        }],
        details: {},
      };
    },
  };
}
