import fs from 'node:fs/promises';
import path from 'node:path';
import { FILE_ROOT, STORAGE_DOMAIN_ID } from './config.js';
import { storageUserRoot, safeUserId } from './shared-storage.js';
export { safeUserId } from './shared-storage.js';
export const SUBAGENT_STATE_DIR = '.pi-subagents';
export function userWorkspaceRoot(userId: string): string { return path.join(FILE_ROOT, safeUserId(userId)); }
/** User cwd contains only user files. Agent resources are loaded from their own source. */
export function userAgentDir(userId: string): string { return userWorkspaceRoot(userId); }
export async function ensureUserAgentDir(userId: string, sourceAgentDir: string): Promise<string> {
  if (!(await fs.stat(sourceAgentDir)).isDirectory()) throw new Error('Agent configuration source is not a directory');
  return storageUserRoot(FILE_ROOT, STORAGE_DOMAIN_ID, userId);
}
