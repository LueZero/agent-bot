/**
 * Agent 事件日誌
 *
 * 寫入 {RUNNER_LOGS_DIR}/{AGENT_ID}-YYYY-MM-DD.log，每日自動輪替。
 * 同時輸出到 stdout。
 * 時間戳使用本地時區（容器需設 TZ=Asia/Taipei 等）。
 */
import fsSync from 'fs';
import path from 'path';
import { AGENT_ID, RUNNER_LOGS_DIR } from './config.js';

fsSync.mkdirSync(RUNNER_LOGS_DIR, { recursive: true });

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

// ── 日期輪替 log stream ──────────────────────────────────────────────────────
let _currentDate = '';
let _stream: fsSync.WriteStream | null = null;

function _getStream(): fsSync.WriteStream {
  const now = new Date();
  const dateStr = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 10);  // YYYY-MM-DD
  if (dateStr !== _currentDate) {
    _stream?.end();
    _currentDate = dateStr;
    const logFile = path.join(RUNNER_LOGS_DIR, `${AGENT_ID}-${dateStr}.log`);
    _stream = fsSync.createWriteStream(logFile, { flags: 'a' });
  }
  return _stream!;
}

export function agentLog(level: LogLevel, tag: string, msg: string): void {
  const now = new Date();
  const ts = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
    .toISOString()
    .replace('T', ' ')
    .replace('Z', '');
  const line = `${ts} [ORCHESTRATION] [${level}] [${AGENT_ID}] [${tag}] ${msg}\n`;
  _getStream().write(line);
  process.stdout.write(line);
}
