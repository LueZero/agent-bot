/**
 * 集中式日誌模組
 *
 * 日誌檔案（每日輪替）：
 *   logs/http-YYYY-MM-DD.log    — 所有 HTTP 請求（4xx/5xx 同時輸出 stdout）
 *   logs/events-YYYY-MM-DD.log  — 協調者內部事件（session / A2A / file / heal / error）
 */

import fsSync from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const LOGS_DIR = process.env.LOGS_DIR ? path.resolve(process.env.LOGS_DIR) : path.resolve(__dirname, '..', 'logs');

// 模組載入時同步建立目錄，確保路由層可以直接 import 使用
fsSync.mkdirSync(LOGS_DIR, { recursive: true });

// ── 日期輪替串流池 ──────────────────────────────────────────────────────────
// key: base name (e.g. "http" | "events")  →  { date, stream }
const _streamCache = new Map<string, { date: string; stream: fsSync.WriteStream }>();

function _dateStr(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 10); // YYYY-MM-DD
}

function _stream(basename: string): fsSync.WriteStream {
  const today = _dateStr();
  const cached = _streamCache.get(basename);
  if (cached && cached.date === today) return cached.stream;
  // 日期切換或首次建立
  cached?.stream.end();
  const filename = `${basename}-${today}.log`;
  const stream = fsSync.createWriteStream(path.join(LOGS_DIR, filename), { flags: 'a' });
  _streamCache.set(basename, { date: today, stream });
  return stream;
}

function _write(basename: string, level: string, msg: string) {
  const ts = new Date().toISOString();
  const line = `${ts} [ORCHESTRATION] [${level}] ${msg}\n`;
  _stream(basename).write(line);
  // WARN / ERROR 同時印到 stdout 方便即時觀察
  if (level === 'WARN' || level === 'ERROR') process.stdout.write(line);
}

// ── HTTP 請求日誌 ────────────────────────────────────────────────────────────
export const httpLog = {
  /**
   * 記錄一筆 HTTP 請求。
   * 4xx/5xx 會同時輸出到 stdout。
   */
  request(method: string, url: string, status: number, ms: number) {
    const level = status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : 'INFO';
    _write('http', level, `${method} ${url} ${status} ${ms}ms`);
  },
};

// ── 協調者事件日誌 ───────────────────────────────────────────────────────────
function _extras(extra?: Record<string, unknown>): string {
  if (!extra) return '';
  return ' ' + Object.entries(extra).map(([k, v]) => `${k}=${v}`).join(' ');
}

export const eventLog = {
  /** Session 生命週期：create | delete | archive */
  session(action: string, sessionId: string, extra?: Record<string, unknown>) {
    _write('events', 'INFO', `[SESSION:${action}] ${sessionId}${_extras(extra)}`);
  },

  /** A2A 委派：delegate | stream | remote | error */
  a2a(action: string, detail: string, extra?: Record<string, unknown>) {
    _write('events', action === 'error' ? 'ERROR' : 'INFO', `[A2A:${action}] ${detail}${_extras(extra)}`);
  },

  /** 檔案操作：upload | delete */
  file(action: string, fileId: string, extra?: Record<string, unknown>) {
    _write('events', 'INFO', `[FILE:${action}] ${fileId}${_extras(extra)}`);
  },

  /** Session auto-heal（runner 重啟後自動修復） */
  heal(sessionId: string, type: 'local' | 'remote') {
    _write('events', 'WARN', `[HEAL] session=${sessionId} type=${type}`);
  },

  /** 一般錯誤 */
  error(context: string, message: string) {
    _write('events', 'ERROR', `[${context}] ${message}`);
  },
};
