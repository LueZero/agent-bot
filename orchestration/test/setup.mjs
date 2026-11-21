import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Test files inherit this from the runner process, so their logs never reach the deployment's logs/.
if (!process.env.LOGS_DIR) {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-orchestration-test-logs-'));
  process.env.LOGS_DIR = logsDir;
  process.on('exit', () => fs.rmSync(logsDir, { recursive: true, force: true }));
}
