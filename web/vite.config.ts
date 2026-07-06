import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5174,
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
