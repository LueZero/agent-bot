#!/bin/sh
set -e

# 允許 subagent 工具 spawn 子進程時找到 pi CLI
export PATH="/app/bin:/app/node_modules/.bin:${PATH}"

# pi-subagents 找子代理人定義檔的根目錄，跟 runner 共用同一個 AGENT_DIR
export PI_CODING_AGENT_DIR="${AGENT_DIR:-/agent-config}"

# 確保 os.homedir() 指向 /home/node，無論容器以什麼使用者執行都能讀到 auth.json
export HOME=/home/node

# 建立必要目錄（以 root 身份執行，可處理 volume 掛載後目錄為 root 所有的情況）
RUNNER_LOGS="${RUNNER_LOGS_DIR:-/logs/agents/main}"
FILE_ROOT="${FILE_ROOT:-/agent-data}"
if [ ! -r "$FILE_ROOT/.agent-storage.json" ]; then
  echo "[entrypoint] Shared storage is not initialized or mounted at $FILE_ROOT" >&2
  exit 1
fi
mkdir -p "${SESSIONS_DIR:-/sessions}" "$RUNNER_LOGS"

# 修正 volume 掛載後可能由 root 建立的目錄擁有者，讓 node 用戶可寫入
chown -R node:node "${SESSIONS_DIR:-/sessions}" "$RUNNER_LOGS" 2>/dev/null || true

echo "[entrypoint] Starting agent runner..."
echo "[entrypoint] Agent: ${AGENT_ID:-unknown}, Port: ${PORT:-3000}"
echo "[entrypoint] AGENT_DIR: ${AGENT_DIR:-/agent-config}"

# 降權為 node 用戶執行，避免以 root 身份運行 Node.js
# 依序嘗試：su-exec（Alpine）→ gosu（Debian）→ su（通用）
if command -v su-exec >/dev/null 2>&1; then
  exec su-exec node node /app/dist/index.js
elif command -v gosu >/dev/null 2>&1; then
  exec gosu node node /app/dist/index.js
else
  exec su -s /bin/sh -c 'exec node /app/dist/index.js' node
fi
