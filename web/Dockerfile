# nanoclaw-pi-web Dockerfile
# Multi-stage build: Vite build → nginx 靜態服務
#
# Runtime 環境變數（nginx proxy 目標，由 docker-compose 傳入）：
#   API_URL   → /api/* 轉發目標
#   ORCH_URL  → /api/orchestration/* 轉發目標

# ── Stage 1: Build ───────────────────────────────────────────────────────────
FROM node:22-alpine AS builder
WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

# ── Stage 2: nginx 靜態服務 ───────────────────────────────────────────────────
FROM nginx:1.27-alpine AS runner

# 複製打包靜態檔
COPY --from=builder /app/dist /usr/share/nginx/html

# 複製 nginx 設定模板（啟動時由 nginx docker entrypoint 用 envsubst 替換）
COPY nginx.conf.template /etc/nginx/templates/default.conf.template

EXPOSE 80
