/**
 * Per-user Agent workspace layout.
 *
 * Each Runner container hosts one Agent. The SDK therefore uses:
 *   /workspace/<userId>/agent-config
 * as both cwd and agentDir. The directory itself is writable, while the
 * canonical Agent source is exposed through top-level symbolic links.
 */
import fs from 'fs/promises';
import path from 'path';

import { WORKSPACE_BASE } from './config.js';

const WRITABLE_DIRECTORIES = ['output', 'files', 'temp'] as const;
const RESERVED_NAMES = new Set<string>(WRITABLE_DIRECTORIES);

export function safeUserId(userId: string): string {
  return userId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'anonymous';
}

export function userWorkspaceRoot(userId: string): string {
  return path.join(WORKSPACE_BASE, safeUserId(userId));
}

export function userAgentDir(userId: string): string {
  return path.join(userWorkspaceRoot(userId), 'agent-config');
}

function isPathInside(parentDir: string, childPath: string): boolean {
  const rel = path.relative(parentDir, childPath);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

async function ensureSourceLink(
  linkPath: string,
  targetPath: string,
  type: 'file' | 'dir',
): Promise<void> {
  const existing = await fs.lstat(linkPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });

  if (existing) {
    if (!existing.isSymbolicLink()) {
      throw new Error(`Reserved Agent source path already exists and is not a symbolic link: ${linkPath}`);
    }
    const [existingTarget, expectedTarget] = await Promise.all([
      fs.realpath(linkPath).catch(() => null),
      fs.realpath(targetPath),
    ]);
    if (existingTarget !== expectedTarget) {
      throw new Error(`Agent source link points to an unexpected target: ${linkPath}`);
    }
    return;
  }

  try {
    await fs.symlink(targetPath, linkPath, type);
  } catch (error: any) {
    // Two sessions for one user may initialize the same layout concurrently.
    if (error?.code !== 'EEXIST') throw error;
    const [existingTarget, expectedTarget] = await Promise.all([
      fs.realpath(linkPath).catch(() => null),
      fs.realpath(targetPath),
    ]);
    if (existingTarget !== expectedTarget) throw error;
  }
}

async function removeLegacyProjectLink(targetRoot: string, sourceRoot: string): Promise<void> {
  const legacyPath = path.join(targetRoot, 'project');
  const existing = await fs.lstat(legacyPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!existing?.isSymbolicLink()) return;

  const rawTarget = await fs.readlink(legacyPath);
  const resolvedTarget = path.resolve(path.dirname(legacyPath), rawTarget);
  const realTarget = await fs.realpath(legacyPath).catch(() => resolvedTarget);
  if (isPathInside(sourceRoot, realTarget)) {
    await fs.unlink(legacyPath);
  }
}

/**
 * Create or refresh the per-user Agent view without overwriting user content.
 *
 * Canonical source names are linked with their original names. `output`,
 * `files` and `temp` are real writable directories. The canonical source mount must
 * remain read-only at deployment level so built-in shell/edit tools cannot
 * modify it through a link.
 */
export async function ensureUserAgentDir(
  userId: string,
  sourceAgentDir: string,
): Promise<string> {
  const sourceRoot = path.resolve(sourceAgentDir);
  const targetRoot = path.resolve(userAgentDir(userId));
  const sourceStat = await fs.stat(sourceRoot).catch(() => null);
  if (!sourceStat?.isDirectory()) {
    throw new Error(`AGENT_DIR is not an accessible directory: ${sourceRoot}`);
  }
  if (isPathInside(sourceRoot, targetRoot) || isPathInside(targetRoot, sourceRoot)) {
    throw new Error('Per-user agent-config and canonical AGENT_DIR must be separate directories');
  }

  await fs.mkdir(targetRoot, { recursive: true });
  await removeLegacyProjectLink(targetRoot, sourceRoot);

  for (const name of WRITABLE_DIRECTORIES) {
    const writablePath = path.join(targetRoot, name);
    const existing = await fs.lstat(writablePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (existing && !existing.isDirectory()) {
      throw new Error(`Writable Agent path exists but is not a directory: ${writablePath}`);
    }
    await fs.mkdir(writablePath, { recursive: true });
  }

  const sourceEntries = await fs.readdir(sourceRoot, { withFileTypes: true });
  for (const entry of sourceEntries) {
    if (RESERVED_NAMES.has(entry.name)) {
      throw new Error(`Canonical Agent source uses reserved workspace name: ${entry.name}`);
    }
    await ensureSourceLink(
      path.join(targetRoot, entry.name),
      path.join(sourceRoot, entry.name),
      entry.isDirectory() ? 'dir' : 'file',
    );
  }

  return targetRoot;
}
