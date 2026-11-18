# Pi Agent Orchestration 開源參考架構

本文件描述 Web／API Orchestrator／Agent Container 三層的關係，以及 Docker Compose 如何組成、啟動與維護這些服務。它是平台拓樸與責任邊界，不限定 Web 必須使用哪一種框架，也不把目前的 Compose 寫法視為不可變規格。

Agent loop、Tools、Permission、Subagent、Memory、Context 等 Agent 內部設計統一放在 [`pi-agent-design/README.md`](pi-agent-design/README.md)。本文件只在跨層流程需要時引用，不重複維護同一份規則。

## 架構範圍

| 本文件負責 | 其他文件負責 |
|---|---|
| Web 如何呼叫平台 API 與接收串流 | Web component、畫面與互動細節由實際前端專案負責 |
| Orchestrator API/control plane 的角色 | Agent 內部 loop 與工具政策見 `pi-agent-design/` |
| Agent Container execution plane 的組成 | 各領域操作手冊見 `agents/<id>/AGENTS.md`、Skills |
| Compose service、network、port、volume、health、lifecycle | 個別功能操作方式見 AGENT/COMPACTION/SUBAGENT 等文件 |

## 開源核心與 Reference Deployment

開源核心只要求下列契約：

- 一個公開的 Orchestrator control plane；
- 一個可重用的 Agent Runner image/runtime；
- `agents/<id>/agent.json`、AGENTS、Skills、Tools 等 profile contract；
- Session、Prompt/SSE、File reference 與 A2A 的版本化 API；
- 0..N 個由 AgentRegistry 發現的 Agent profiles。

以下皆為可選 extension，不是核心固定名稱：

- Web UI 或其他 API consumer；
- coordinator profile；
- local subagent、scheduler、Compose admin；
- database、message queue、device、media、knowledge 或 remote adapters；
- 任何特定領域的 Agent、sidecar、port 與 host mount。

核心不保留任何特殊 Agent ID。是否需要 coordinator、有哪些 workers、使用哪些 ports，都由 deployment manifest/Compose 決定。新的下游專案應能只替換 `agents/`、Compose override 與必要 adapters，而不修改 Runner 核心。

## 三層邏輯架構

```text
┌──────────────────────────────────────────────────────────────┐
│ Layer 1 — Web / API Consumer                                 │
│ Browser、管理介面、其他 API Client                             │
│ 建立 Session、上傳檔案、送出 Prompt、接收 SSE/WebSocket         │
└──────────────────────────────┬───────────────────────────────┘
                               │ HTTP / SSE / WebSocket
                               ▼
┌──────────────────────────────────────────────────────────────┐
│ Layer 2 — API Orchestrator / Control Plane                   │
│ Auth、Session metadata、File、Agent Registry、A2A、Task       │
│ 驗證 user/agent/session、選擇 Runner、代理串流、管理服務        │
└──────────────────────────────┬───────────────────────────────┘
                               │ Internal HTTP / SSE / A2A
                               ▼
┌──────────────────────────────────────────────────────────────┐
│ Layer 3 — Agent Containers / Execution Plane                 │
│ coordinator（選用）+ worker agents（0..N）+ domain adapters    │
│ Runner + pi AgentSession + Agent config + domain services    │
│ 執行 model/tool、保存 JSONL、操作 workspace／授權外部系統       │
└──────────────────────────────────────────────────────────────┘
```

這是邏輯三層，不代表一定要部署為三台主機。現況由一個 Orchestrator service 與多個 Agent services 組成；Web 可以由 Orchestrator static hosting、反向代理或另一個前端服務提供。

## Layer 1 — Web / API Consumer

Web 層只面向 Orchestrator，不應直接知道或呼叫任何 `agent-<id>:<port>` Runner 位址。

主要責任：

- 取得登入 Token，對 `/api/*` 請求帶入使用者身分。
- 顯示可用 Agent、Skills、Prompt templates 與服務狀態。
- 建立／選擇 Session，送出 Prompt、Steer、Follow-up、Abort、Compact。
- 上傳附件並只傳遞 Orchestrator 核發的 file/session reference。
- 消費 SSE，依 `type` 處理 progress、tool、usage、compaction、done、error。
- 使用 WebSocket 接收 Session／背景工作的主動通知。
- 未來 approval 上線後，顯示 preview 並提交結構化 allow/deny action。

Web 層不負責：

- 判斷工具是否安全；
- 保管 Agent 長效憑證；
- 自行組裝 Runner URL；
- 用隱藏按鈕或前端狀態取代伺服器 authorization。

目前 orchestration repository 沒有正式產品 Web 實作，因此本層描述的是 API consumer contract。UI/Input 的缺口分別記錄在 [Ch.13](pi-agent-design/13-terminal-ui.md) 與 [Ch.14](pi-agent-design/14-input-interaction.md)。

## Layer 2 — API Orchestrator / Control Plane

Orchestrator 是 Web 與 Agent Containers 之間的唯一公開控制面。入口位於 [`src/index.ts`](../src/index.ts)。

### 組成

| 元件 | 責任 | 主要路徑 |
|---|---|---|
| Auth middleware | 驗證會員 JWT/API key、建立 user identity | `/auth`、`src/middleware/auth.ts` |
| AgentRegistry | 發現 local/remote Agents、提供 endpoint 與 metadata | `/api/agents` |
| SessionStore | 保存 user/agent/session metadata 與 usage | `/api/sessions` |
| Messages proxy | Prompt SSE、Abort、Steer、Follow-up、Compact | `/api/messages` |
| FileService | 上傳、ownership、分享與 attachment reference | `/api/files` |
| A2ARouter | local/remote Agent 委派、串流、retry、abort | `/a2a` |
| TaskScheduler | one-shot/cron task 與 run 狀態 | `/api/tasks` |
| Compose control | 管理允許的服務 start/stop/build/log stream | `/api/compose` |
| WebSocket hub | 依 user/session/agent 推送通知 | `/api/ws` |

Orchestrator 保存的是 control-plane metadata；模型對話、工具執行與領域程序仍在 Runner。它不應直接實作某個領域 Agent 的判斷規則。

### Orchestrator 邊界

- 公開 API 先通過 authentication、authorization、rate limit 與 schema validation。
- `userId`、`sessionId`、`agentId` 的 ownership 必須在此建立，並以可信 claim 傳給 Runner。
- Orchestrator 可以選擇 Runner、代理串流與管理 lifecycle，但不能替工具 Policy Engine 猜測安全性。
- `/api/compose` 是管理面，必須保持 admin-only；Docker socket 不可暴露給一般 Agent。
- `/a2a` 是 service/Agent transport，不是給任意 Web Client 使用的替代 Prompt API。

## Layer 3 — Agent Container / Execution Plane

每個 Agent service 包含相同的 Runner 核心，再依領域加入不同的 Agent config、Skills、Tools、依賴與背景服務。

### 通用 Runner 組成

| 元件 | 責任 |
|---|---|
| `agent-config.ts` | 讀取 provider/model/tools/context/sampling |
| `model-loader.ts` | 建立 pi AuthStorage、ModelRegistry 與 Model |
| `session-manager.ts` | 建立／還原 AgentSession、JSONL、resources |
| ResourceLoaders | 載入 AGENTS、Skills、Prompts 與平台附加提示 |
| Tool loader/factory | built-ins、Runner tools、Agent custom tools |
| Prompt routes | sync/SSE prompt、steer、follow-up、compact |
| Session routes | create/read/history/stats/abort/delete |
| Runtime policies | loop guard、public progress、final response guard |

Runner 入口位於 [`container/runner/src/index.ts`](../container/runner/src/index.ts)。Agent 內部設計及符合度見 [Pi Agent SDK 逐章索引](pi-agent-design/README.md)。

### 可插拔容器 Profile

核心架構不定義固定 Agent 名稱或數量。部署者可依需求組合：

| Profile | Runner 外可加入的組成 |
|---|---|
| coordinator | routing、local subagents、A2A delegation |
| read-only worker | 搜尋、分析、驗證工具 |
| data connector | DB、MQ、HTTP 或其他資料來源 adapter |
| monitoring worker | health、事件與通知程序 |
| action worker | 外部系統 mutation；必須有 approval/idempotency |
| media/device adapter | FastAPI、streaming、device gateway 等 sidecar |
| knowledge worker | indexing、retrieval、graph 或 domain library |
| remote integration | SSH、remote orchestrator、host mount；預設最小權限 |

這些服務的能力與安全等級不同，不代表都應取得相同 shell、filesystem、network 或 secret 權限。具體缺口見 [Ch.06 Tools](pi-agent-design/06-tools.md) 與 [Ch.08 Subagents](pi-agent-design/08-sub-agents.md)。

## 主要跨層流程

### 一般 Prompt 與串流

```text
Web
  ├─ POST /api/sessions
  ├─ POST /api/messages/send
  │        │
  │        ▼
  │   Orchestrator 驗證 ownership、解析 Agent endpoint
  │        │
  │        ▼
  │   Runner /sessions/:id/prompt/stream
  │        │
  │        ▼
  └─ SSE ← progress/tool/usage/done/error
```

Orchestrator 應保有 Web 連線與 Runner 連線的取消傳播；Web 斷線不一定代表應刪除 Session，但必須有明確的 abort/background policy。

### 檔案與附件

```text
Web upload
  → Orchestrator FileService（owner/fileId）
  → Session attachment reference
  → Runner 取得已解析且授權的附件
  → Agent tool 只讀／連結到 user workspace
```

Runner 不應信任 Web 傳入的任意 host/container path；任何跨 A2A 分享也要由接收端重新驗證 owner/session。

### Agent-to-Agent 委派

```text
Parent Agent delegate_agent
  → Orchestrator /a2a/call/stream
  → AgentRegistry 查詢目標代理人定義
       │
       ├─ 有 remoteOrchestrator（且非自身）
       │    → _callRemoteOrchestratorStream
       │    → remoteOrchestrator /a2a/call/stream（SSE 代理）
       │    → 遠端 Orchestrator 路由到本機 Runner
       │    → SSE 事件透明轉傳回主串流
       │
       ├─ 有本機 endpoint（無 remoteOrchestrator）
       │    → callStream 直連 Runner
       │    → Runner /sessions/:id/prompt/stream
       │    → SSE progress + structured delegate_status
       │
       └─ 無 endpoint
            → _callRemote 廣播 REMOTE_ORCHESTRATORS
            → 降級同步呼叫，包成 delegation 事件
  → Parent Agent 合成回覆
```

**跨主機代理人路由規則**（`agent.json` 欄位）：

| 欄位 | 說明 |
|---|---|
| `endpoint` | 本機 Runner URL；僅在**無** `remoteOrchestrator` 時直連 |
| `remoteOrchestrator` | 遠端 Orchestrator URL；設定後委派一律透過此 URL 代理 |
| `remoteAgentId` | 遠端的 agent ID；不填則與本機 ID 相同 |

`remoteOrchestrator` 路由優先於 `endpoint` 直連，確保跨主機部署時不因 `localhost` 語意衝突造成 `fetch failed`。
```

委派 transport 與 parent/child lifecycle 見 [Ch.08](pi-agent-design/08-sub-agents.md)、[Ch.10](pi-agent-design/10-coordination.md)、[Ch.16](pi-agent-design/16-remote.md)。

### 排程工作

```text
Web/API 建立 Task
  → PgTaskStore
  → TaskScheduler 到期觸發
  → Target Runner 建立 Session 並執行 Prompt
  → Run result/status 持久化
```

Scheduler 是 Orchestrator control-plane 元件，不是新的 Agent 類型。

## 跨層責任與資料邊界

| 資料／能力 | Web | Orchestrator | Runner/Container |
|---|---|---|---|
| 使用者登入憑證 | 短效 client token | 驗證／換發 | 不接收原始登入憑證 |
| Session ownership | 選擇 reference | 唯一權威 | 接收簽章後的 user/session claim |
| Agent registry | 顯示 | 唯一權威 | 回報自身 metadata |
| Prompt/attachments | 提交 | 驗證、代理 | 執行 |
| Model/API secret | 不可見 | 原則上不轉存 | 透過最小範圍 broker 取得 |
| Tool approval | 顯示與決定 | 簽發 approval | 驗證後執行 |
| JSONL/tool output | 不直接掛載 | 經授權代理 | 儲存與產生 |
| Docker control | 無 | admin-only | 無 |

現況尚未完全達到此目標邊界，尤其 Runner authentication、Session path、built-in shell 隔離與長效 secrets；這些屬已知缺口，不應從圖表推論為已完成。

## Compose 變體

| 檔案 | 用途 | `DEPLOY_ENV` |
|---|---|---|
| [`docker-compose.yml`](../docker-compose.yml) | 開發／預設 | `dev` |
| [`docker-compose-qas.yml`](../docker-compose-qas.yml) | QAS | `qas` |
| [`docker-compose-prod.yml`](../docker-compose-prod.yml) | Production | `prod` |
| [`docker-compose-rtsp.yml`](../docker-compose-rtsp.yml) | 選用的 media/RTSP extension | 不適用 |

dev、qas、prod 主服務拓樸相同，主要差異是 `DEPLOY_ENV` 與環境檔／部署值。任何結構修改都應同步三份 Compose，或後續改成 base file + override 以避免漂移。

## 服務階段

```text
Phase 1 — Build base
  agent-base（profile: build）
        │
        ├──────────────┐
        ▼              ▼
Phase 2 — Build/start Agent runners
  coordinator（選用）  worker agents（0..N）
        │              │
        └──────┬───────┘
               ▼
Phase 3 — Readiness
  各 Runner :9999 healthcheck
               │
               ▼
Phase 4 — Start Orchestrator
  orchestrator :9999（host 預設 19000）
               │
               ▼
Phase 5 — Runtime
  Client → Orchestrator → internal Agent/A2A
```

注意：reference Compose 現況只宣告部分啟動依賴，而且沒有完整使用 `condition: service_healthy`。因此圖中的完整 readiness 是目標語意，不是目前已被 Compose 強制的保證。

## 服務角色

| 邏輯 Service | 數量 | Image/build | 公開性 | 額外程序 |
|---|---:|---|---|---|
| `agent-base` | 1 build target | `container/Dockerfile.base` | 不運行 | build profile only |
| `agent-<id>` | 0..N | base image 或 `agents/<id>/Dockerfile` | internal only | 依 profile 加入 sidecar/process |
| `orchestrator` | 1..N | `Dockerfile.orchestrator` | 對 Web/API 公開 | HTTP、SSE、WebSocket、Scheduler |
| extension services | 0..N | upstream/custom image | 依需求 | media、database proxy、device gateway 等 |

實際 reference deployment 的 service IDs、ports 與 build paths 以 Compose 檔為準，可使用 `docker compose config --services` 取得；它們不是開源架構的固定清單。

### 安全差異

Reference Compose 目前會發布多個 Runner host ports，但 Runner 沒有 authentication middleware。Production 目標應改用 internal `expose` 或完全不宣告連接埠，只允許 Orchestrator 所在 Docker network 連入。詳見 [`pi-agent-design/16-remote.md`](pi-agent-design/16-remote.md)。

## Build 階段

### Base image

`agent-base` 由 [`container/Dockerfile.base`](../container/Dockerfile.base) 建立，提供：

- Node runtime；
- Runner dependencies/build output；
- 通用 entrypoint；
- pi SDK runtime。

它使用 Compose `build` profile，不是常駐服務：

```powershell
docker compose --profile build build agent-base
```

### Agent images

- 不需額外依賴的 Agent 可直接使用 base image。
- 需要 adapter、sidecar 或額外 dependency 的 Agent 以自己的 Dockerfile 繼承／擴充 base image。
- 各 Dockerfile 安裝的 Python/npm/system 依賴應鎖 exact version；目前仍有 `latest` 或未鎖定安裝，屬供應鏈缺口。
- Agent source 在 runtime 由 bind mount 提供，不應將 secret bake 進 image。

## Start 階段

建議操作順序：

1. 建立／更新 `agent-base`。
2. build 所有有專用 Dockerfile 的 Agent。
3. 啟動 Agents。
4. 等待必要 Agents healthcheck 為 healthy。
5. 啟動 Orchestrator。
6. 從 Orchestrator `/health` 及 Agent registry 驗證整體 readiness。

目前 `docker compose up` 可以自動處理基本建立順序，但沒有完整健康依賴。正式環境應加：

```yaml
depends_on:
  <required-agent-service>:
    condition: service_healthy
```

若所有領域 Agent 都是啟動必要條件，逐一加入；若允許 degraded startup，Orchestrator readiness 應回報哪些 Agent unavailable。

## Runtime 網路

- 主 Compose 未自訂 network，使用專案 default bridge network。
- 一般 Agent 的 `ORCHESTRATOR_URL` 預設為 `http://orchestrator:9999`。
- Remote integration profile 可指向另一個 Orchestrator 或 host gateway，但必須明確配置 trust 與 egress policy。
- Client 應只連 Orchestrator host port。
- Runner 之間的 A2A 由 Orchestrator 路由，不應讓 Client 直接呼叫 Runner。

建議拆成：

- `edge` network：只包含 reverse proxy／Orchestrator；
- `agent-internal` network：Orchestrator 與 Runners；
- 依領域配置 egress allowlist；
- DB/MQ/設備 network 只連需要的 Agent。

## Volume 階段

各 Runner 的共同掛載概念：

| Mount | 用途 | 目標權限 |
|---|---|---|
| `agents/<id>` → `/agent-config` | AGENTS、Skills、Tools、manifest；per-user workspace 以 symlink 引用 | read-write、同 Agent 全使用者共享 |
| `data/workspace/agents/<id>` → `/workspace` | 使用者工作目錄 | read-write |
| `data/workspace/uploads` → `/shared` | 上傳附件 | read-only |
| `data/sessions/agents/<id>` → `/sessions` | JSONL、meta、artifacts、logs | read-write |
| `${USERPROFILE}/.pi/agent` → `/home/node/.pi/agent` | pi auth/model 設定 | 目前 read-write |

Orchestrator 主要掛載：

| Mount | 用途 |
|---|---|
| `/var/run/docker.sock` | Compose 管理 |
| project host dir | Compose/Agent 設定讀取 |
| `data/sessions` | Session metadata |
| `data/workspace` | workspace/uploads |
| `agents` | Agent registry |

### Volume 缺陷

- 同一 Agent Runner 可看到該 Agent 的全部使用者 workspace/session；built-in bash 會繞過 user path helper。
- `/agent-config` 是共享可寫來源；任一 Session 經 `/workspace/<userId>/agent-config` 內的 symlink 修改檔案，都會回寫 `agents/<id>` 並影響同 Agent 的其他使用者與後續 Session。system workspace 綁定只降低模型忘記 cwd 的機率，不提供寫入隔離。
- pi auth directory 對 Agent shell 可讀，且目前不是唯讀。
- Docker socket 讓 Orchestrator 具主機級管理能力；必須只限 admin API，最好改用受限 socket proxy。
- 任何 remote integration 或外部 host mount 都需要獨立 allowlist、read-only 預設及 approval。

## Health 與 Restart 階段

- 所有長駐服務使用 `restart: unless-stopped`。
- Runner healthcheck 呼叫容器內 `:9999/health`。
- Orchestrator healthcheck 呼叫 `http://localhost:9999/health`。
- Healthcheck 應區分：
  - liveness：process/event loop 尚存活；
  - readiness：config/schema/model/required service 已可用；
  - degraded：非必要 Agent 或外部 dependency 不可用。

目前 health 主要檢查 HTTP 存活，未完整涵蓋 model、DB/MQ、A2A auth 與專業背景程序。

## Stop 與清理階段

停止時應按下列順序：

1. Orchestrator readiness 轉 false，不再接受新 Prompt/Task。
2. 停止 Scheduler 建立新 run。
3. 等待或取消進行中的 Prompt/A2A/background subagent。
4. flush Session metadata、Insight 與 Task 狀態。
5. 關閉 WebSocket/SSE。
6. dispose Runner AgentSession、child process、timer。
7. 停止專業背景服務及容器。

目前尚未形成統一 graceful shutdown/drain contract；`restart: unless-stopped` 只能重啟 process，不能保證工作狀態一致。

## 環境必要條件

Production Compose 強制：

- `JWT_SECRET`
- `A2A_SHARED_SECRET`

可選／依部署：

- `MEMBER_JWT_SECRET`
- `API_KEY`
- `ORCHESTRATOR_BASE_URL`
- `ORCHESTRATION_HOST_DIR`
- `<PROFILE>_ORCHESTRATOR_URL`（選用 remote integration）
- Agent 的 model/provider 設定由各 `agent.json` 提供。

Secret 不應提交在 Agent `.env`、Compose 明文或長效共享掛載；應改為 Docker secrets 或短效 credential broker。

## Compose 驗收清單

- [ ] dev/qas/prod 結構由共同 base/override 管理或 CI diff 驗證。
- [ ] Runner 不發布 host ports。
- [ ] Agent source 的共享 read-write 是明確產品決策，具備變更稽核、備份、回滾與並行寫入保護；auth/secrets 不對 shell 暴露。
- [ ] Orchestrator 等待必要 Agent healthy，或明確進入 degraded mode。
- [ ] Runner、專業背景程序全部使用非 root UID 與 restrictive umask。
- [ ] Agent source read-only，auth/secrets 不對 shell 暴露。
- [ ] 每個 mount 有 owner、read/write 理由與備份／清除政策。
- [ ] Docker socket 經受限 proxy 或移除。
- [ ] liveness/readiness/degraded 狀態可區分。
- [ ] graceful drain、cancel、dispose 已測試。
- [ ] images 與 dependencies 使用 exact version/digest。
