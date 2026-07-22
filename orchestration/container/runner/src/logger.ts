/**
 * Agent 事件日誌
 *
 * 寫入 {RUNNER_LOGS_DIR}/{AGENT_ID}-YYYY-MM-DD.log，每日自動輪替。
 * 同時輸出到 stdout。
 * 時間戳使用本地時區（容器需設 TZ=Asia/Taipei 等）。
 */
import fsSync from 'fs';
import path from 'path';
import { AGENT_ID, RUNNER_LOGS_DIR, RUNNER_LOG_FULL_PROVIDER_REQUESTS } from './config.js';

fsSync.mkdirSync(RUNNER_LOGS_DIR, { recursive: true });

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

// ── 日期輪替 log stream ──────────────────────────────────────────────────────
let _currentDate = '';
let _stream: fsSync.WriteStream | null = null;
let _providerDate = '';
let _providerStream: fsSync.WriteStream | null = null;

const SENSITIVE_KEYS = new Set([
  'authorization', 'proxy-authorization', 'api-key', 'apikey', 'api_key',
  'access-token', 'access_token', 'refresh-token', 'refresh_token',
  'password', 'secret', 'cookie', 'set-cookie', 'token',
]);

/** Return a JSON-safe copy while preserving the full provider payload except secrets. */
export function redactProviderPayload(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'undefined') return null;
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => redactProviderPayload(item, seen));
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    output[key] = SENSITIVE_KEYS.has(key.toLowerCase()) ? '[REDACTED]' : redactProviderPayload(item, seen);
  }
  return output;
}

function _getProviderStream(): fsSync.WriteStream {
  const dateStr = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  if (dateStr !== _providerDate) {
    _providerStream?.end();
    _providerDate = dateStr;
    const logFile = path.join(RUNNER_LOGS_DIR, `${AGENT_ID}-provider-requests-${dateStr}.jsonl`);
    _providerStream = fsSync.createWriteStream(logFile, { flags: 'a', mode: 0o600 });
  }
  return _providerStream!;
}

export function logFullProviderRequest(
  sessionId: string,
  turn: number,
  payload: unknown,
): void {
  if (!RUNNER_LOG_FULL_PROVIDER_REQUESTS) return;
  const record = {
    timestamp: new Date().toISOString(),
    event: 'full_provider_request',
    agentId: AGENT_ID,
    sessionId,
    turn,
    payload: redactProviderPayload(payload),
  };
  _getProviderStream().write(`${JSON.stringify(record)}\n`);
}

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
