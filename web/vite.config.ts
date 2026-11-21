import { defineConfig, createLogger } from "vite";
import react from "@vitejs/plugin-react";

// 過濾 Vite WS proxy 的正常斷線 log 噪音：
// 瀏覽器關閉 tab / 重整時，orchestrator 的 native ping 會命中
// Vite 已關閉的 browser socket，導致 write ECONNABORTED。
// 這是正常的 TCP 斷線行為，不是應用程式錯誤，不需要 log。
const logger = createLogger();
const _warn = logger.warn.bind(logger);
const _error = logger.error.bind(logger);

// 判斷是否為正常瀏覽器斷線引發的 WS proxy 寫入錯誤
const isNormalWsDisconnect = (msg: string) =>
  msg.includes("ws proxy socket error") &&
  (msg.includes("ECONNABORTED") || msg.includes("ECONNRESET") || msg.includes("EPIPE"));

// 後端（orchestrator / api）未啟動或 --watch 重啟時，前端每 5 秒的 /health 輪詢與
// WS 重連都會觸發 proxy error 並印出整段 stack。改為每個錯誤碼每 30 秒只印一行摘要。
const BACKEND_DOWN_CODES = new Set(["ECONNREFUSED", "ECONNRESET"]);
const BACKEND_DOWN_LOG_INTERVAL_MS = 30_000;
const lastBackendDownLog = new Map<string, number>();
const errCode = (err?: unknown) => String((err as { code?: unknown } | undefined)?.code ?? "");
const isBackendDownProxyError = (msg: string, err?: unknown) =>
  /(http|ws) proxy error/.test(msg) && BACKEND_DOWN_CODES.has(errCode(err));

logger.warn = (msg, options) => {
  if (isNormalWsDisconnect(msg)) return;
  _warn(msg, options);
};
logger.error = (msg, options) => {
  // Vite 6 在 socket.on('error') 中呼叫 config.logger.error()，不是 warn()
  if (isNormalWsDisconnect(msg)) return;
  if (isBackendDownProxyError(msg, options?.error)) {
    const code = errCode(options?.error);
    const now = Date.now();
    if (now - (lastBackendDownLog.get(code) ?? 0) < BACKEND_DOWN_LOG_INTERVAL_MS) return;
    lastBackendDownLog.set(code, now);
    _warn(`backend proxy ${code}: 後端未啟動或重啟中，前端會自動重試（30 秒內相同錯誤不再顯示）`, { timestamp: true });
    return;
  }
  _error(msg, options);
};

export default defineConfig({
  customLogger: logger,
  plugins: [react()],
  server: {
    host: true,
    port: 5174,
    proxy: {
      // orchestrator (sessions / agents / ws)
      "/api/orchestration": {
        // orchestrator 只監聽 IPv4（0.0.0.0）；用 127.0.0.1 避免 Node 先嘗試 ::1
        target: "http://127.0.0.1:9000",
        changeOrigin: true,
        ws: true,
        rewrite: (path) => path.replace(/^\/api\/orchestration/, ""),
      },
      // api (members / auth / permissions)
      "/api": {
        target: "http://localhost:8000",
        changeOrigin: true,
      },
    },
  },
});
