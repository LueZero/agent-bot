import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Test files inherit this from the runner process, so their logs never reach the deployment's logs/.
if (!process.env.LOGS_DIR) {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-orchestration-test-logs-'));
  process.env.LOGS_DIR = logsDir;
  process.on('exit', () => fs.rmSync(logsDir, { recursive: true, force: true }));
}
if (!process.env.FILE_ROOT) {
  process.env.FILE_ROOT = path.join(process.env.LOGS_DIR, 'shared-files');
  fs.mkdirSync(process.env.FILE_ROOT, { recursive: true });
  fs.writeFileSync(path.join(process.env.FILE_ROOT, '.agent-storage.json'), JSON.stringify({ storageDomainId: process.env.STORAGE_DOMAIN_ID ?? 'shared-main', version: 1 }));
}
process.env.SESSION_ROOT ??= path.join(process.env.LOGS_DIR, 'sessions');
process.env.SESSIONS_DIR ??= path.join(process.env.LOGS_DIR, 'runner-sessions');
