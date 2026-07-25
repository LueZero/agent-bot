/** Write caller-provided content to an explicitly selected workspace path. */
import fs from 'fs/promises';
import { constants as fsConstants } from 'fs';
import path from 'path';
import { Type } from '@earendil-works/pi-ai';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { userAgentDir } from '../workspace-layout.js';

const MAX_WRITE_BYTES = 10 * 1024 * 1024;

export function makeWriteWorkspaceFileTool(userId: string): ToolDefinition {
  const workspaceDir = path.resolve(userAgentDir(userId));

  return {
    name: 'write_workspace_file',
    label: 'Write workspace file',
    description: [
      'Writes content to an exact, caller-selected path inside the current user workspace.',
      'Use this when the user requests a file artifact or when a file is the appropriate deliverable and no agent-specific file-writing workflow is available.',
      'The tool never chooses an output directory, filename, or artifact policy. Follow the user request, skill, AGENTS.md, and project conventions first, then pass that exact workspace-relative path.',
      'Do not relocate, duplicate, or replace an artifact created by another workflow merely to make it downloadable.',
      'After a successful write, call link_workspace_file with the same path only when the user needs a preview or download link.',
    ].join('\n'),
    parameters: Type.Object({
      path: Type.String({
        description: 'Exact workspace-relative path selected from the applicable user or project instructions. Absolute paths and parent traversal are rejected.',
      }),
      content: Type.String({ description: 'UTF-8 text, or Base64 data when encoding is base64.' }),
      encoding: Type.Optional(Type.Union(
        [Type.Literal('utf8'), Type.Literal('base64')],
        { description: 'Content encoding. Defaults to utf8.' },
      )),
      overwrite: Type.Optional(Type.Boolean({
        description: 'Whether an existing file may be replaced. Defaults to false to avoid accidental path collisions.',
      })),
    }),

    async execute(_id, params) {
      const input = params as { path: string; content: string; encoding?: 'utf8' | 'base64'; overwrite?: boolean };
      const requestedPath = input.path?.trim();
      if (!requestedPath) {
        return { content: [{ type: 'text' as const, text: 'Path is required.' }], details: { isError: true } };
      }

      const normalizedPath = requestedPath.replace(/\\/g, '/');
      if (
        path.isAbsolute(requestedPath)
        || normalizedPath.startsWith('/')
        || normalizedPath.split('/').some(segment => segment === '..')
      ) {
        return {
          content: [{ type: 'text' as const, text: 'Path must be workspace-relative and must not contain parent traversal.' }],
          details: { isError: true },
        };
      }

      const absolutePath = path.resolve(workspaceDir, normalizedPath);
      if (!absolutePath.startsWith(workspaceDir + path.sep) || absolutePath === workspaceDir) {
        return {
          content: [{ type: 'text' as const, text: 'Path resolves outside the workspace or does not identify a file.' }],
          details: { isError: true },
        };
      }

      const buffer = Buffer.from(input.content, input.encoding === 'base64' ? 'base64' : 'utf8');
      if (buffer.length > MAX_WRITE_BYTES) {
        return {
          content: [{ type: 'text' as const, text: `File exceeds the 10 MB limit (${buffer.length} bytes).` }],
          details: { isError: true },
        };
      }

      const realWorkspaceDir = await fs.realpath(workspaceDir);
      let existingAncestor = path.dirname(absolutePath);
      while (existingAncestor !== workspaceDir) {
        const exists = await fs.lstat(existingAncestor).then(() => true).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        });
        if (exists) break;
        existingAncestor = path.dirname(existingAncestor);
      }
      const realExistingAncestor = await fs.realpath(existingAncestor);
      if (
        realExistingAncestor !== realWorkspaceDir
        && !realExistingAncestor.startsWith(realWorkspaceDir + path.sep)
      ) {
        return {
          content: [{ type: 'text' as const, text: 'Path traverses a symbolic link outside the workspace.' }],
          details: { isError: true },
        };
      }

      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      const realParentDir = await fs.realpath(path.dirname(absolutePath));
      if (realParentDir !== realWorkspaceDir && !realParentDir.startsWith(realWorkspaceDir + path.sep)) {
        return {
          content: [{ type: 'text' as const, text: 'Path traverses a symbolic link outside the workspace.' }],
          details: { isError: true },
        };
      }

      if (input.overwrite === true) {
        try {
          const existing = await fs.lstat(absolutePath);
          if (existing.isSymbolicLink()) {
            return {
              content: [{ type: 'text' as const, text: 'Refusing to overwrite a symbolic link.' }],
              details: { isError: true },
            };
          }
        } catch (error: any) {
          if (error?.code !== 'ENOENT') {
            return {
              content: [{ type: 'text' as const, text: `Target could not be inspected: ${error?.message ?? String(error)}` }],
              details: { isError: true },
            };
          }
        }
      }

      const flags = fsConstants.O_WRONLY
        | fsConstants.O_CREAT
        | (fsConstants.O_NOFOLLOW ?? 0)
        | (input.overwrite === true ? fsConstants.O_TRUNC : fsConstants.O_EXCL);
      try {
        const handle = await fs.open(absolutePath, flags, 0o666);
        try {
          await handle.writeFile(buffer);
        } finally {
          await handle.close();
        }
      } catch (error: any) {
        if (error?.code === 'EEXIST') {
          return {
            content: [{ type: 'text' as const, text: `File already exists: ${normalizedPath}. Set overwrite to true only when replacement is intended.` }],
            details: { isError: true },
          };
        }
        return {
          content: [{ type: 'text' as const, text: `File could not be written: ${error?.message ?? String(error)}` }],
          details: { isError: true },
        };
      }

      return {
        content: [{
          type: 'text' as const,
          text: `Wrote ${buffer.length} bytes to ${normalizedPath}. Use this same path with link_workspace_file only if a user-facing file link is needed.`,
        }],
        details: { workspaceFile: { path: normalizedPath, sizeBytes: buffer.length } },
      };
    },
  };
}
