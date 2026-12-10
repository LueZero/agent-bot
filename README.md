# Agent Bot

[![Version](https://img.shields.io/badge/version-0.1.0-blue)](https://github.com/your-org/agent-bot/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Docker](https://img.shields.io/badge/Docker-required-2496ED?logo=docker&logoColor=white)](https://www.docker.com/)
[![npm](https://img.shields.io/badge/npm-required-CB3837?logo=npm&logoColor=white)](https://www.npmjs.com/)

以 [`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi) 為核心的多使用者 AI 代理人協作平台。靈感來自 [nanoclaw](https://github.com/nanocoai/nanoclaw) 的容器隔離哲學，將其延伸為企業 / 團隊場景下的 Web 平台：多人同時線上、多個專業代理人容器並行、跨主機 Agent-to-Agent 委派，以及完整的會話管理與即時串流回應。

---

## 功能

- **聊天工作區** — `web` 提供對話清單、工具過程、檔案樹與文件／互動網站預覽；圖片保留在聊天內
- **多使用者管理** — JWT 鑑權，對話與檔案 API 按登入者檢查歸屬；Agent shell 的共用掛載邊界見安全文件
- **多代理人** — 多個 Docker 容器代理人並行，各自獨立，可動態新增
- **Agent-to-Agent（A2A）協作** — 代理人可將子任務委派給本機或跨主機的其他代理人
- **子代理人（Subagent）** — 同容器內 spawn 角色進程（規劃師、偵察員）分工執行
- **跨主機部署** — 透過統一 Orchestrator 代理，使用者感受不到代理人部署位置的差異
- **即時串流（SSE）** — 思考過程與工具呼叫即時顯示，不需等全部完成
- **即時語音** — 可選的獨立語音服務，連結目前聊天室代理人並支援插話
- **檔案管理** — 受管 Runner 共用同一 SMB 使用者目錄；獨立 A2A 代理人以標準檔案 Part 收發檔案，不必掛載平台 SMB。
- **對話壓縮** — 自動 / 手動壓縮長對話 context，兼容各模型視窗限制
- **對話分析與排程** — 工作區內查看分析進度、結果與公開設定，並建立排程及檢視執行記錄
- **多 LLM Provider** — GitHub Copilot、OpenAI、Anthropic、Gemini、Groq、DeepSeek、xAI，以及 Ollama / vLLM / LM Studio 地端模型

---

## 架構概覽

```
Web  :5174
  ├─ /api/*               → Member API  :8000  [會員/JWT]
  └─ /api/orchestration/* → Orchestrator :9000  [代理人/會話]
                                  │
                    ┌─────────────┼─────────────┐
                    ▼             ▼             ▼
              Agent Runner  Agent Runner   Agent Runner  ...
                 :8001         :8002         :800x
               agent-main    agent-xxx      (自訂)
```

聊天工作區整合 [agegr/pi-web](https://github.com/agegr/pi-web)，平台由 Orchestrator 管理使用者、Session、Run、A2A 與 SMB 檔案。代理人選擇、對話分析及排程位於聊天工具列，平台導覽與帳號設定使用同一入口；委派子對話為唯讀，可返回父對話繼續。整合範圍與來源授權見 [聊天工作區文件](web/src/components/bot/pi-chat/README.md)。

本機對話使用 Runner Prompt SSE；遠端對話與委派由中央經 Agent Card 選用 A2A 1.0 HTTP+JSON。Pi SDK 負責模型、對話及工具執行。詳見 [A2A 協定](orchestration/docs/A2A.md)及 [SDK 使用指南](orchestration/docs/pi-agent-design/00-sdk-usage.md)。

每個 Agent Runner 以 `pi` SDK 運行，Orchestrator 透過 `agents/` 目錄自動掃描並載入所有代理人，無需額外設定。詳見 [orchestration/docs/ARCHITECTURE.md](orchestration/docs/ARCHITECTURE.md)。

**共用委派契約**：協調者依當輪授權目錄中的技能與描述選擇目標；技能宣告不等於服務在線。工具權限、委派終態與取消授權由平台執行，不靠模型提示詞保證。各部署自行設定專業代理人、模型、端點及可委派目標；新增代理人不需要改協調者的路由程式。詳見 [A2A 核心設計](orchestration/docs/A2A.md)與 [Agent 配置](orchestration/docs/AGENT.md)。

---

## 快速開始

### 前置需求

- Node.js 22+
- Docker + Docker Compose
- GitHub Copilot 訂閱 _或_ 任一 LLM API Key

### 設定環境變數

```bash
cp orchestration/.env.example orchestration/.env
cp api/.env.example api/.env
```

必填項目：

| 檔案 | 變數 | 說明 |
|------|------|------|
| `orchestration/.env` | `JWT_SECRET` | JWT 簽名密鑰（生產必填） |
| `orchestration/.env` | `A2A_SHARED_SECRET` | A2A 節點共享密鑰（生產必填） |
| `api/.env` | `MEMBER_JWT_SECRET` | 會員 JWT 簽名密鑰 |
| `api/.env` | `DB_HOST` / `DB_PASSWORD` | PostgreSQL 連線資訊 |

> **使用 GitHub Copilot**：執行 `npx @earendil-works/pi-ai login github-copilot` 完成裝置驗證即可，不需要 API Key。認證資訊存於 `~/.pi/agent/auth.json`，Docker 容器以 bind-mount 自動讀取。

### 安裝相依套件

```bash
cd orchestration && npm install
cd ../api && npm install
cd ../web && npm install
```

### 開發模式

先將 `orchestration/.env` 的 `ORCHESTRATOR_URL` 設為 `http://host.docker.internal:9000`、`CONTAINER_FILE_ROOT=/agent-data`，讓容器內 Runner 連回主機 Orchestrator。Linux 的連線方式見部署文件。

首次使用新的資料目錄時，請先依 [SMB 維運指南](orchestration/docs/SMB.md)完成初始化。接著在三個終端分別執行：

```bash
cd orchestration && npm run dev   # Orchestrator :9000
cd api && npm run dev             # Member API :8000
cd web && npm run dev             # Web :5174
```

開啟瀏覽器 `http://localhost:5174`。

即時語音為選用服務，需另外啟動並配置語音模型、服務密鑰及允許的來源；代理人工具需在兩個服務啟用。設定與限制見 [voice 文件](voice/README.md)。

### Docker Compose

儲存目錄初始化、遠端 SMB 掛載與更新方式見 [SMB 維運指南](orchestration/docs/SMB.md)。

```bash
cd orchestration

# 建置共用基礎映像（首次或 Dockerfile 變更後執行）
npm run build:agent-base

# 啟動所有服務（ORCHESTRATOR_URL 使用 .env.example 的容器預設值）
docker compose up -d

# 停止
docker compose down
```

---

## 新增代理人

1. 建立 `orchestration/agents/<id>/agent.json`（模型、工具、endpoint）
2. 建立 `orchestration/agents/<id>/AGENTS.md`（系統提示）
3. 建立 `orchestration/agents/<id>/Dockerfile`（`FROM agent-base:latest`）
4. 在 `docker-compose.yml` 複製 `agent-main` 服務區塊，修改 `AGENT_ID` 與 host port
5. 重啟 Orchestrator — 自動掃描並載入，無需其他設定

```jsonc
// agent.json 最小範例
{
  "id": "my-agent",
  "name": "我的代理人",
  "endpoint": "http://localhost:8009",
  "provider": "github-copilot",
  "model": "gpt-4o",
  "contextWindow": 128000,
  "maxTokens": 4096,
  "tools": ["read", "write", "bash", "grep", "find", "ls"],
  "delegation": { "enabled": true, "maxParallel": 2 },
  "a2aEnabled": true
}
```

支援的 provider：`github-copilot` / `anthropic` / `openai` / `google` / `groq` / `openrouter` / `deepseek` / `xai` / `ollama` / `vllm` / `lmstudio`

詳見 [orchestration/docs/AGENT.md](orchestration/docs/AGENT.md)。

---

## 安全

系統採縱深防禦架構：**Rate Limiting → Auth Middleware → Prompt Guard → 系統提示邊界**。

生產環境啟動時會自動驗證密鑰均已更換預設值，否則拒絕啟動。詳見 [orchestration/docs/SECURITY.md](orchestration/docs/SECURITY.md)。

---

## 文件

| 文件 | 說明 |
|------|------|
| [web/src/components/bot/pi-chat/README.md](web/src/components/bot/pi-chat/README.md) | 聊天工作區、分析／排程視窗、檔案預覽與維護方式 |
| [orchestration/docs/ARCHITECTURE.md](orchestration/docs/ARCHITECTURE.md) | 對話流程、檔案與對話管理、日誌 |
| [voice/README.md](voice/README.md) | 即時語音服務、模型介面與設定 |
| [orchestration/docs/DEPLOYMENT.md](orchestration/docs/DEPLOYMENT.md) | 服務部署、環境設定與驗證 |
| [orchestration/docs/SMB.md](orchestration/docs/SMB.md) | 共用儲存初始化、掛載、更新與排錯 |
| [orchestration/docs/A2A.md](orchestration/docs/A2A.md) | Card、Task、遠端對話及委派 |
| [orchestration/docs/pi-agent-design/README.md](orchestration/docs/pi-agent-design/README.md) | SDK 使用、教材對照與後續設計 |
| [orchestration/docs/AGENT.md](orchestration/docs/AGENT.md) | 代理人配置、模型設定、自訂工具與技能 |
| [orchestration/docs/SECURITY.md](orchestration/docs/SECURITY.md) | 威脅模型、防禦架構、生產部署要求 |
| [orchestration/docs/SUBAGENT.md](orchestration/docs/SUBAGENT.md) | 子代理人機制與定義格式 |
| [orchestration/docs/COMPACTION.md](orchestration/docs/COMPACTION.md) | 對話壓縮策略與各模型適配 |
| [orchestration/docs/LEADERBOARD.md](orchestration/docs/LEADERBOARD.md) | 會話洞察與排行榜功能 |
| [orchestration/README.md](orchestration/README.md) | Orchestrator 配置細節 |
| [api/README.md](api/README.md) | Member API 配置細節 |
| [web/README.md](web/README.md) | 前端配置細節 |

---

## 貢獻

歡迎提交 Issue 與 Pull Request。修改前請先閱讀 [ARCHITECTURE.md](orchestration/docs/ARCHITECTURE.md) 了解系統邊界，安全相關改動請同步更新 [SECURITY.md](orchestration/docs/SECURITY.md)。

```bash
# 提交前執行檢查與測試
cd orchestration && npm run typecheck && npm test
cd ../api && npm run typecheck
cd ../web && npm run test:chat && npm run build
```

---

## License

MIT © 2026 agent-bot contributors

See [LICENSE](LICENSE) for full text. The imported pi-web workspace retains its MIT license and [third-party notices](web/src/components/bot/pi-chat/THIRD_PARTY_NOTICES.md). This project is inspired by [nanoclaw](https://github.com/nanocoai/nanoclaw) and built on top of the [pi](https://github.com/earendil-works/pi) agent SDK.
