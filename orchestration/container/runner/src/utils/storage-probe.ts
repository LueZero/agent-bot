import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Health probe for directories a service must be able to write; cached briefly so frequent
 * health checks do not hammer the disk. Paths are never reported to callers.
 */
export function storageProbe(directories: string[], cacheMs = 5000, mustExist: string[] = []): () => Promise<boolean> {
  let checkedAt = 0;
  let healthy = true;
  let pending: Promise<boolean> | undefined;
  const check = async () => {
    for (const directory of directories) {
      const file = path.join(directory, `.health-${process.pid}-${Date.now()}`);
      try {
        if (mustExist.includes(directory)) {
          if (!(await fs.stat(directory)).isDirectory()) throw new Error('Expected an existing mounted directory');
        } else await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(file, 'ok');
        await fs.rm(file, { force: true });
      } catch (error) {
        console.warn(`[health] Storage check failed for ${directory}:`, (error as Error).message);
        return false;
      }
    }
    return true;
  };
  return async () => {
    if (Date.now() - checkedAt < cacheMs) return healthy;
    pending ??= check().then(result => {
      healthy = result;
      checkedAt = Date.now();
      return result;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}
