#!/bin/sh
set -e

# 允許 subagent 工具 spawn 子進程時找到 pi CLI
export PATH="/app/node_modules/.bin:${PATH}"

# pi-subagents 找子代理人定義檔的根目錄，跟 runner 共用同一個 AGENT_DIR
export PI_CODING_AGENT_DIR="${AGENT_DIR:-/agent-config}"

# 確保 os.homedir() 指向 /home/node，無論容器以什麼使用者執行都能讀到 auth.json
export HOME=/home/node

mkdir -p "${WORKSPACE_DIR:-/workspace}" "${SESSIONS_DIR:-/sessions}" /shared

echo "[entrypoint] Starting nanoclaw-pi agent runner..."
echo "[entrypoint] Agent: ${AGENT_ID:-unknown}, Port: ${PORT:-3000}"
echo "[entrypoint] AGENT_DIR: ${AGENT_DIR:-/agent-config}"

exec node /app/dist/index.js
