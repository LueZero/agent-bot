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

logger.warn = (msg, options) => {
  if (isNormalWsDisconnect(msg)) return;
  _warn(msg, options);
};
logger.error = (msg, options) => {
  // Vite 6 在 socket.on('error') 中呼叫 config.logger.error()，不是 warn()
  if (isNormalWsDisconnect(msg)) return;
  _error(msg, options);
};

export default defineConfig({
  customLogger: logger,
  plugins: [react()],
  server: {
    port: 5174,
    host: true,
    proxy: {
      // nanoclaw-pi orchestrator (sessions / agents / ws)
      "/api/orchestration": {
        target: "http://localhost:9000",
        changeOrigin: true,
        ws: true,
        rewrite: (path) => path.replace(/^\/api\/orchestration/, ""),
      },
      // nanoclaw-pi-api (members / auth / permissions)
      "/api": {
        target: "http://localhost:8000",
        changeOrigin: true,
      },
    },
  },
});
