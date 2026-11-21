# Pi Agent Orchestration 架構

這份文件說明平台由哪些元件組成、請求如何在元件之間流動，以及如何用 Docker Compose 建置、啟動與維護。適合第一次接觸專案、要部署或要修改跨元件流程的人閱讀。

代理人內部的設計（Agent loop、工具、權限、Subagent、記憶、Context）不在本文件範圍，請見 [`pi-agent-design/README.md`](pi-agent-design/README.md)。安全政策與已知風險見 [SECURITY.md](SECURITY.md)。

## 目錄

- [總覽](#總覽)
- [元件與責任](#元件與責任)
- [對話模式：direct 與 delegated](#對話模式direct-與-delegated)
- [主要跨層流程](#主要跨層流程)
- [執行政策與逾時](#執行政策與逾時)
- [模型容量](#模型容量)
- [Session 生命週期](#session-生命週期)
- [跨層責任與資料邊界](#跨層責任與資料邊界)
- [Compose 變體與服務角色](#compose-變體與服務角色)
- [Build 階段](#build-階段)
- [Start 階段](#start-階段)
- [Runtime 網路](#runtime-網路)
- [Volume 階段](#volume-階段)
- [Health 與 Restart 階段](#health-與-restart-階段)
- [Stop 與清理階段](#stop-與清理階段)
- [環境變數](#環境變數)
- [Compose 驗收清單（待辦）](#compose-驗收清單待辦)

## 總覽

先記住三條規則：

1. **使用者與外部系統只呼叫 Orchestrator**，不直接呼叫代理人的 Runner。
2. **每個代理人是一個獨立的 Runner 容器**，各自保留對外 port；Orchestrator 負責認證、Session 紀錄、檔案與路由。
3. **委派只走一層**：使用者直接對話的 Session 可以委派其他代理人，被委派的 Session 不能再委派。

```text
┌──────────────────────────────┐
│ pi-web（前端）或其他 API 呼叫者 │  登入、選代理人、送訊息、上傳檔案、接收 SSE
└──────────────┬───────────────┘
               │ HTTP / SSE / WebSocket
               ▼
┌──────────────────────────────┐
│ Orchestrator（控制面）          │  認證、Session 索引、FileService、
│                              │  A2A 路由、執行政策、排程
└──────┬───────────────┬───────┘
       │ 本機           │ 跨主機
       ▼               ▼
┌──────────────┐  ┌────────────────────┐
│ 本機 Runner   │  │ 遠端主機的 Orchestrator │ → 該主機的本機 Runner
│ （pi SDK      │  └────────────────────┘
│ AgentSession）│
└──────────────┘
```

這是邏輯分層，不代表一定要三台主機。參考部署是一個 Orchestrator 服務加多個代理人服務；前端由獨立的 pi-web 專案提供。

本平台不保留任何特殊的代理人 ID，也不限定代理人數量。參考部署包含：

- **協調者 `main`**：直接使用 base image 的一般代理人，通常是使用者的主要入口。
- **本機 worker**：與 Orchestrator 在同一台主機的代理人。
- **遠端 worker**：在另一台主機，經由對方 Orchestrator 存取。
- **需要額外依賴的專用代理人**：使用自己的 Dockerfile；有的繼承 base image，有的因 glibc 等需求另行建置 Runner。

下游專案應能只替換 `agents/`、Compose 與必要的 adapter，而不修改 Runner 核心。

## 元件與責任

### pi-web（前端）

pi-web 是參考前端，以 Nginx 提供靜態頁面，並把 `/api/orchestration/` 反向代理到 Orchestrator（SSE 關閉緩衝、支援 WebSocket upgrade），把 `/api/` 代理到會員 API（登入與會員 JWT）。

前端負責：

- 取得登入 Token，呼叫 Orchestrator API。
- 顯示代理人、Skills 與服務狀態。
- 建立／選擇 Session，送出 Prompt、Steer、Follow-up、Abort、Compact。
- 上傳附件，只傳遞 Orchestrator 核發的檔案 ID。
- 依 SSE 事件 `type` 顯示 progress、tool、usage、compaction、done、error。
- 透過 `/api/ws` WebSocket 維持連線狀態。

前端**不**負責：判斷工具是否安全、保管代理人憑證、自行組裝 Runner URL，或用隱藏按鈕取代伺服器端授權。

### Orchestrator（控制面）

入口是 [`src/index.ts`](../src/index.ts)。它保存控制面資料（Session 索引、檔案、Run 狀態），模型對話與工具執行則在 Runner。

| 元件 | 責任 | API 路徑 |
|---|---|---|
| Auth middleware | 驗證 JWT／API key／A2A 密鑰，建立使用者身分 | `/auth`、[`src/middleware/auth.ts`](../src/middleware/auth.ts) |
| AgentRegistry | 掃描 `agents/*/agent.json`，提供本機／遠端代理人定義；檔案變更自動重載 | `/api/agents` |
| SessionStore | 保存 Session 與 Run 的索引、用量、父子關係 | `/api/sessions` |
| Messages proxy | Prompt SSE、Abort、Steer、Follow-up、Compact | `/api/messages` |
| FileService | 上傳、擁有者檢查、分享、下載 | `/api/files`、`/api/sessions/:id/files` |
| A2A 路由 | 本機／跨主機委派、串流、取消、產出回收 | `/a2a` |
| 執行政策 | 讀取 `agents/runtime-policy.json` 並提供給 Runner | `/api/runtime-policy`、`/a2a/runtime-policy` |
| TaskScheduler | 單次／cron 排程（需設定 `DB_HOST` 才啟用） | `/api/tasks` |
| Compose 控制 | 管理服務 start/stop/build/log（僅限管理員） | `/api/compose` |
| WebSocket hub | 連線狀態與通知 | `/api/ws` |

### Runner（執行面）

每個代理人容器都跑同一個 Runner 核心（[`container/runner/src/index.ts`](../container/runner/src/index.ts)），再依代理人加入不同的設定、Skills、工具、依賴與背景服務。

| 元件 | 責任 |
|---|---|
| `agent-config.ts` | 讀取 `agent.json` 的 provider、model、tools、context、sampling |
| `model-loader.ts` | 建立 pi AuthStorage、ModelRegistry 與 Model |
| `session-manager.ts` | 建立／還原 AgentSession、JSONL、工具與資源 |
| ResourceLoaders | 載入 AGENTS、Skills、Prompts 與平台附加提示（含安全邊界，見 [SECURITY.md](SECURITY.md)） |
| 工具 | pi 內建工具、平台工具（委派、讀共享檔案等）、代理人自訂工具 |
| Prompt／Session routes | prompt（同步／SSE）、steer、follow-up、compact、歷史、統計、取消、刪除 |
| 執行期防護 | loop guard、context guard、公開進度、最終回覆檢查 |

## 對話模式：direct 與 delegated

| | direct Session | delegated Session |
|---|---|---|
| 怎麼產生 | 使用者直接對任一已登錄代理人建立 | 被其他代理人委派時由 Orchestrator 建立（child Session） |
| 可否委派 | 可以（需該代理人在 `agent.json` 啟用 `delegation`） | 不行，不載入 A2A 工具 |
| 本容器 `subagent` | 可以 | 可以（前景執行、深度上限 1、受父 Run 的期限與取消約束） |

委派規則：

- `delegate_agent`：委派一個目標。
- `delegate_parallel`：一次委派 2 到 `maxParallel` 個**不同**目標。`maxParallel` 由 `agent.json` 的 `delegation.maxParallel` 設定，預設 2、上限 8；設為 1 時不提供此工具。
- 可用 `delegation.allowedTargets` 限制可委派的目標；目標可以包含 `main` 或自己。
- 限制依 Session 血緣，不依代理人角色：`main` 與 worker 的 direct Session 規則相同。
- Orchestrator 在 direct Session 送出 prompt 時簽發短效 **delegation capability**（HMAC），綁定使用者、代理人、Session、Run 與 deadline。A2A 路由驗證它後才受理委派。
- 同一來源 Session 同時進行的委派超過 `maxParallel` 回 429；同一個 child Session 已有執行中的 Run 回 409。

一句話區分：**Session 管歷史，Run 管一次執行，artifact 管檔案交付。**

## 主要跨層流程

### 一般 Prompt 與串流

```text
前端
  ├─ POST /api/sessions                （建立 Session，指定 agentId）
  ├─ POST /api/messages/send           （SSE）
  │        ▼
  │   Orchestrator 驗證擁有者、解析代理人位置、建立 Run
  │        ▼
  │   本機 Runner /sessions/:id/prompt/stream
  │   （遠端代理人則經本機 Orchestrator 代理到對方 Orchestrator）
  │        ▼
  └─ SSE ← progress / tool / usage / done / error
```

- 每次 prompt 都有 runId、deadline 與取消傳播。
- 前端斷線視為要求停止，不刪 Session，也不偷偷轉成背景工作。
- SSE 必須收到終止事件才算完成；錯誤或停止未確認時，前端以 `GET /api/sessions/:id/runs/:runId` 查詢實際狀態。

### 外部系統如何呼叫代理人

外部系統一律呼叫 **Orchestrator**，不要直接呼叫 Runner port。直接呼叫 Runner 會繞過 Session 紀錄、檔案存取控制、執行政策、Run 追蹤與中止、遠端路由與產出回收。

| 呼叫者 | 流程 | 認證 |
|---|---|---|
| 代表使用者的系統（聊天、整合前台） | `POST /api/sessions`（`agentId`）→ `POST /api/sessions/:id/files` 上傳 → `POST /api/messages/send`（SSE，帶 `attachmentIds`） | API key 或 JWT |
| 服務對服務、沒有使用者介面 | `POST /a2a/call`（同步 JSON）或 `POST /a2a/call/stream`（SSE） | `X-A2A-Secret`，以 `X-Forwarded-User` 指定歸屬使用者 |

要使用另一台主機的代理人，可以直接呼叫該主機的 Orchestrator，或呼叫本機 Orchestrator 由 `remoteOrchestrator` 轉送。後者的 Session、檔案與 Run 紀錄會留在本機，較好追蹤。

### Agent-to-Agent 委派

```text
父 Session 呼叫 delegate_agent／delegate_parallel（每個目標一條呼叫）
  → Orchestrator /a2a/call/stream
  → 驗證 delegation capability 與 delegation 設定
  → 併發檢查：來源 Session ≤ maxParallel（429）、同一 child 不重疊（409）
  → 建立或沿用 child Session（delegated，記錄父子關係）
  → 依 AgentRegistry 決定路由：
       ├─ 有 remoteOrchestrator → 轉送到遠端 Orchestrator（SSE 透明轉傳）
       ├─ 只有本機 endpoint     → 直連本機 Runner /sessions/:id/prompt/stream
       └─ 本機找不到定義        → 依序詢問 REMOTE_ORCHESTRATORS
  → 子代理人以 delegate_status 回報結果與 artifacts
  → Orchestrator 把 artifacts 收回來源 FileService 並驗證 SHA-256
  → 父 Session 整合回覆
```

取消與失敗：

- 同步與 SSE 斷線都會傳遞取消；結果不明時另送 run 專屬 abort，等待 `cancelGraceMs` 加轉送餘裕，仍未確認則明示 `STOP_UNCONFIRMED`。
- SDK 未配合取消時，Run 保持 `cancelling` 並維持 Session 鎖，不把 HTTP 結束當成工作結束。
- 取消不刪除 child Session，也不回滾已發生的副作用。
- 傳輸失敗一律轉成 `TARGET_UNAVAILABLE`、`CONNECT_TIMEOUT`、`STREAM_INCOMPLETE`、`TIMEOUT` 或 `CANCELLED`，前端與父代理人不會看到原始 errno 或內部 URL。詳見 [傳輸失敗錯誤碼](requirements/00001/DESIGN-SPEC.md#14-錯誤碼一覽)。

更多細節見 [Ch.08 Subagents](pi-agent-design/08-sub-agents.md)、[Ch.10 Coordination](pi-agent-design/10-coordination.md)、[Ch.16 Remote](pi-agent-design/16-remote.md) 與 [委派端對端測試報告](requirements/00001/TEST-REPORT.md)。

### 跨主機路由

`agent.json` 中與路由有關的欄位：

| 欄位 | 說明 |
|---|---|
| `endpoint` | 本機 Runner URL；只有**沒有** `remoteOrchestrator` 時才會直連 |
| `remoteOrchestrator` | 遠端 Orchestrator URL；設定後一律經它代理，優先於 `endpoint` |
| `remoteAgentId` | 遠端的代理人 ID；不填則與本機 ID 相同 |

規則：

- 跨主機一律經對方 Orchestrator，**不直接打遠端 Runner**；這也避免 `localhost` 在不同主機語意不同造成連線失敗。
- 帶 `remoteForwarded` 的轉送請求只能落到該節點的本機 Runner，不會再被轉往第三台主機。
- 使用者直接對話遠端代理人時，同樣由本機 Orchestrator 代理。
- 服務之間以共用的 `A2A_SHARED_SECRET` 認證。這是已知限制：Runner 的 shell 讀得到此密鑰，因此它不是對惡意程式的完整隔離（見 [SECURITY.md](SECURITY.md#agent-runner-網路現況)）。

### 檔案與附件

**輸入（附件）**

- 上傳後存在 `data/workspace/uploads/<userId>/`，Runner 以唯讀方式在 `/shared/<userId>/...` 讀取。
- 委派到本機代理人時直接引用 `/shared` 路徑；跨主機時先上傳到目標主機的 FileService，接收端再檢查擁有者與路徑。
- Runner 不信任呼叫者傳入的任意主機或容器路徑。

**輸出（產出）**

- 子代理人只交付列在 `delegate_status.artifacts` 的檔案，每次最多 8 個，回收時比對 SHA-256。
- 子代理人改了工作區檔案卻沒列入時，父代理人會收到 `[Not delivered]` 提示，檔案留在子代理人工作區。

**檔案類型政策**

- 伺服器依副檔名決定儲存與下載的 MIME，不信任客戶端宣告；未列入允許清單的副檔名一律當成 `application/octet-stream`。
- 封鎖執行檔與安裝檔副檔名，以及內容為 PE、ELF、Mach-O 的檔案，回 415 `FILE_TYPE_BLOCKED`。
- 下載一律 `Content-Disposition: attachment` 加 `X-Content-Type-Options: nosniff`。
- 預設單檔上限 10 MB（`MAX_FILE_SIZE_MB`）。

### 排程工作

```text
前端／API 建立 Task → PgTaskStore → TaskScheduler 到期觸發
  → 目標 Runner 建立 Session 並執行 Prompt → 結果與狀態寫回資料庫
```

Scheduler 是 Orchestrator 的元件，不是新的代理人類型。只有設定 `DB_HOST` 時才啟用；未設定時 `/api/tasks` 不提供。

## 執行政策與逾時

所有逾時集中在 [`agents/runtime-policy.json`](../agents/runtime-policy.json)：

| 鍵 | 用途 |
|---|---|
| `runTimeoutMs` | 一次 Run 的總期限 |
| `connectTimeoutMs` | 建立連線期限 |
| `modelRequestTimeoutMs`／`modelIdleTimeoutMs` | 模型請求總時間／無輸出閒置時間（長時間工具執行不算模型閒置） |
| `compactionTimeoutMs` | Context 壓縮期限 |
| `cancelGraceMs` | 取消後等待確認的寬限 |
| `delegationTimeoutMs` | 委派期限 |
| `modelMaxRetries`／`retryBaseDelayMs` | 模型暫時性錯誤的重試次數與退避基準 |

政策如何生效：

```text
agents/runtime-policy.json
  → Orchestrator 已認證的政策 API
  → Runner 驗證後快取到 SESSIONS_DIR/runtime-policy.json
  → 每個新 Run 取一份不可變快照
```

- 每個節點使用自己的政策；跨主機轉送只能**縮限**，不能放寬。
- 新 Run 重新解析政策，進行中的 Run 不受影響。修改檔案不需重建 image。
- Runner 的 health 不等待 Orchestrator，避免啟動互相卡住；從未取得政策時不接新工作，失聯時沿用快取並顯示來源與驗證時間。
- 舊的逾時環境變數已廢棄，Runner 會忽略並警告。
- Orchestrator 與 Runner 各自有 `src/utils/execution-policy.ts`，契約由 [`test/execution-policy.test.mjs`](../test/execution-policy.test.mjs) 驗證一致；新增欄位時兩邊要同步更新。

完整說明見 [唯一執行政策設定](requirements/00001/DESIGN-SPEC.md#9-唯一執行政策設定)。

## 模型容量

- **有效 context** = min(`agent.json` 宣告的 context, 模型伺服器實際載入的 context)。伺服器無法回報時以 `agent.json` 為準。
- 有效 context **不依平行數切分**；每個對話都可使用完整的有效 context。
- 部署時需確保：`模型伺服器載入的 context ≥ parallel × 單一對話峰值`，建議每個平行槽 ≥ 32768 tokens。
- 多個對話同時用量造成的短暫超量，以退避重試處理。
- 單一則訊息估算後放不進 context 時，送出前就回 `CONTEXT_EXCEEDED`。

詳見 [模型容量](requirements/00001/DESIGN-SPEC.md#10-模型容量) 與 [COMPACTION.md](COMPACTION.md)。

## Session 生命週期

- **不會因閒置自動過期**，由使用者刪除。
- **刪除分兩階段**：先標記為 `deleting`（不再接新工作），通知所有相關節點（含 child）清理；全部確認後才移除紀錄。尚未全部確認時回 202 `SESSION_DELETE_PENDING`，由背景定期重試。部分節點清理失敗時保留來源紀錄，不宣稱分散式交易已完成。
- **唯一的自動清理例外**：父 Session 在另一台主機的委派 child，閒置超過 `SESSION_MAX_AGE_DAYS`（預設 30 天），且來源主機以 `GET /a2a/sessions/:parentId/liveness` 回答父 Session 已不存在，才會被移除。

## 跨層責任與資料邊界

| 資料／能力 | 前端 | Orchestrator | Runner |
|---|---|---|---|
| 登入憑證 | 持有短效 token | 驗證 | 不接收原始登入憑證 |
| Session 擁有權 | 選擇 Session | 唯一權威 | 接收 Orchestrator 傳來的 user／session |
| 代理人登錄 | 顯示 | 唯一權威 | 回報自身資訊 |
| Prompt／附件 | 提交 | 驗證、代理 | 執行 |
| 模型／API 密鑰 | 看不到 | 不轉存 | 由掛載的 pi 設定讀取 |
| JSONL／工具輸出 | 不直接掛載 | 經授權代理 | 儲存與產生 |
| Docker 控制 | 無 | 僅管理員 | 無 |

**現況尚未完全達到上表的理想邊界**：Runner 沒有逐代理人身分與 Session 擁有權驗證、built-in shell 沒有隔離、長效密鑰仍可被讀取。請勿從圖表推論這些已完成，細節見 [SECURITY.md](SECURITY.md)。

## Compose 變體與服務角色

### Compose 檔案

| 檔案 | 用途 | `DEPLOY_ENV` |
|---|---|---|
| [`docker-compose.yml`](../docker-compose.yml) | 開發／預設 | `dev` |
| [`docker-compose-qas.yml`](../docker-compose-qas.yml) | 測試環境 | `qas` |
| [`docker-compose-prod.yml`](../docker-compose-prod.yml) | 正式環境 | `prod` |
| [`docker-compose-rtsp.yml`](../docker-compose-rtsp.yml) | 選用的影像串流擴充 | 不適用 |

開發、測試、正式三份的服務拓樸相同，主要差異是 `DEPLOY_ENV` 與環境值。修改結構時要同步三份（或日後改成 base + override）。

### 服務角色

| 服務 | 數量 | Image／Dockerfile | 對外 | 備註 |
|---|---:|---|---|---|
| `agent-base` | 1 | [`container/Dockerfile.base`](../container/Dockerfile.base)（Node 22 Alpine） | 不執行 | 只在 `build` profile 建置 |
| `agent-<id>` | 0..N | 直接用 `agent-base:latest`，或 `agents/<id>/Dockerfile` | 每個代理人獨立 host port（容器內 `:9999`） | 專用代理人可另開 sidecar port |
| `orchestrator` | 1 | [`Dockerfile.orchestrator`](../Dockerfile.orchestrator)（Node 22 slim + Docker CLI） | host 預設 `9000` → 容器 `9999` | HTTP、SSE、WebSocket、Scheduler |
| 擴充服務 | 0..N | 上游或自訂 image | 依需求 | 例如影像串流 |

實際服務 ID 與 port 以 Compose 檔為準，可用 `docker compose config --services` 列出。參考 Compose 的代理人 host port 為 `8001`–`10008`。

## Build 階段

### 建置順序

1. **先建 base image**：`agent-base` 提供 Node runtime、Runner 編譯結果、通用 entrypoint 與 pi SDK。
2. **再建 Orchestrator 與有自己 Dockerfile 的代理人**。

```powershell
# 在 Orchestrator 專案根目錄
docker compose -f docker-compose.yml --profile build build agent-base
docker compose -f docker-compose.yml build
```

- 測試或正式環境把 `-f` 換成該主機使用的 Compose 檔。
- 協調者 `main` 在參考 Compose 中直接使用 `agent-base:latest`，不另建 image。
- 需要額外依賴的專用代理人使用自己的 Dockerfile：多數 `FROM agent-base:latest`；有的從 base 複製 Runner 到其他基底映像；有的因 glibc 等需求自行建置 Runner。**後兩種不會自動吃到 base 的更新**，Runner 程式變更後要一併重建。
- 部分專用代理人需要額外的設定檔或外部檔案，請依其 Dockerfile 與 Compose 說明在建置／啟動前準備。密鑰依部署程序管理，不要寫入指令或 image。

前端在 pi-web 專案根目錄建置：

```powershell
docker compose build web
```

### 注意事項

- `build` 只產生 image，不會更新執行中的容器；請在維護時段以部署程序更新，並確認新版 Orchestrator 政策端點可用後再開始工作。
- 執行政策模組隨各自 `src` 的 TypeScript 編譯，不需要額外套件或建置步驟。
- `Dockerfile.orchestrator` 會把整個 `agents` 目錄複製進 image；建置前確認其中沒有不該打包的密鑰。之後的 bind mount 不會移除已打包的檔案。
- 各 Dockerfile 仍有 `latest` 或未鎖版本的依賴，屬於供應鏈待改善項目。

## Start 階段

建議順序：

1. 建立／更新 `agent-base`。
2. 建置所有有專用 Dockerfile 的代理人。
3. 啟動代理人。
4. 等待必要代理人的 healthcheck 變成 healthy。
5. 啟動 Orchestrator。
6. 以 Orchestrator `/health` 與 `/api/agents` 確認整體就緒。

目前參考 Compose 的 Orchestrator 只宣告 `depends_on: agent-main`，沒有使用 `condition: service_healthy`，因此上述就緒順序**不是** Compose 強制保證。正式環境建議加上：

```yaml
depends_on:
  <required-agent-service>:
    condition: service_healthy
```

若允許部分代理人未就緒也啟動，Orchestrator 應回報哪些代理人無法使用。

## Runtime 網路

- 參考 Compose 未自訂 network，使用專案預設 bridge network。
- 代理人的 `ORCHESTRATOR_URL` 預設為 `http://orchestrator:9999`；遠端 worker 可用 `<AGENT>_ORCHESTRATOR_URL` 指向另一台主機的 Orchestrator。
- Orchestrator 可用 `REMOTE_ORCHESTRATORS`（逗號分隔）列出遠端節點，供本機找不到代理人定義時查詢。
- 設有 `remoteOrchestrator` 的代理人，其 `endpoint` 屬於遠端主機，AgentRegistry 不會改寫成 Docker 內部名稱。
- 前端經 Orchestrator 存取；其他整合若要直連代理人的獨立 port，必須自行建立呼叫者認證與授權。

建議日後拆分：

- `edge` network：只含反向代理與 Orchestrator。
- `agent-internal` network：Orchestrator 與 Runners。
- 依代理人設定對外連線白名單；資料庫、訊息佇列、設備網路只接給需要的代理人。

## Volume 階段

每個 Runner 的共同掛載：

| 主機路徑 → 容器路徑 | 用途 | 權限 |
|---|---|---|
| `agents/<id>` → `/agent-config` | AGENTS、Skills、工具、`agent.json`；各使用者工作區以 symlink 引用 | 讀寫，同代理人所有使用者共用 |
| `data/workspace/agents/<id>` → `/workspace` | 使用者工作目錄 | 讀寫 |
| `data/workspace/uploads` → `/shared` | 上傳附件 | 唯讀 |
| `data/sessions/agents/<id>` → `/sessions` | JSONL、metadata、產出、政策快取 | 讀寫 |
| `logs/agents` → `/logs/agents` | 代理人事件日誌 | 讀寫 |
| `${USERPROFILE}/.pi/agent` → `/home/node/.pi/agent` | pi 認證與模型設定 | 目前為讀寫 |

Orchestrator 的掛載：

| 掛載 | 用途 |
|---|---|
| `/var/run/docker.sock` | Compose 管理 |
| 專案目錄（`ORCHESTRATION_HOST_DIR`，唯讀） | 讀取 Compose 與代理人設定 |
| `data/sessions` | Session 索引 |
| `data/workspace` | 工作區與上傳檔 |
| `agents`（唯讀） | 代理人登錄與執行政策 |

### Volume 缺陷

- 同一代理人的 Runner 看得到該代理人所有使用者的工作區與 Session；built-in shell 會繞過以使用者區分路徑的輔助函式。
- `/agent-config` 是共用且可寫的來源：任一 Session 經工作區內的 symlink 修改檔案，會寫回 `agents/<id>`，影響同代理人的其他使用者與後續 Session。工作區綁定提示只降低模型用錯目錄的機率，不提供寫入隔離。
- pi 認證目錄對代理人 shell 可讀，且目前不是唯讀。
- Docker socket 讓 Orchestrator 擁有主機級管理能力；必須只開放給管理員 API，最好改用受限的 socket proxy。
- 任何遠端整合或外部主機掛載都需要獨立白名單、預設唯讀與人工核准。

## Health 與 Restart 階段

- 所有常駐服務使用 `restart: unless-stopped`。
- Orchestrator 與 Runner 的 `/health` 都會**實際寫入探測**儲存區（Orchestrator 檢查 Session 與上傳目錄），失敗回 503 `STORAGE_UNAVAILABLE`。
- 多數 Runner 的 healthcheck 呼叫容器內 `:9999/health`；部分專用代理人改為檢查其背景程序是否存活。
- 目前 health 不涵蓋模型、資料庫／訊息佇列與專用背景服務的可用性。建議日後區分：
  - liveness：程序仍存活；
  - readiness：設定、模型與必要服務已可用；
  - degraded：非必要代理人或外部依賴不可用。

## Stop 與清理階段

目標順序：

1. Orchestrator 停止接受新的 Prompt／Task。
2. 停止 Scheduler 建立新 Run。
3. 等待或取消進行中的 Prompt、委派與背景 subagent。
4. 寫回 Session、Insight 與 Task 狀態。
5. 關閉 WebSocket／SSE。
6. 釋放 Runner 的 AgentSession、子程序與計時器。
7. 停止專用背景服務與容器。

現況：Orchestrator 收到 SIGINT／SIGTERM 時只停止 Scheduler 與設定監看、關閉 HTTP 伺服器後結束，**尚未有統一的 drain 流程**。`restart: unless-stopped` 只能重啟程序，不能保證工作狀態一致；重啟後 Orchestrator 會把遺留的執行中紀錄對帳修正。

## 環境變數

參考 Compose（三份皆同）啟動 Orchestrator 時**必填**：

- `JWT_SECRET`
- `A2A_SHARED_SECRET`

`NODE_ENV=production` 時另有啟動前檢查，見 [SECURITY.md](SECURITY.md#生產環境密鑰強制驗證)。

選用／依部署：

| 變數 | 用途 |
|---|---|
| `MEMBER_JWT_SECRET` | 驗證會員 API 簽發的 JWT；未設定時沿用 `JWT_SECRET` |
| `API_KEY` | 管理員 API key |
| `DELEGATION_CAPABILITY_SECRET` | 委派 capability 簽章密鑰；未設定時沿用 `A2A_SHARED_SECRET` |
| `ORCHESTRATOR_BASE_URL` | 本節點對外 URL（跨主機回呼與 liveness 查詢使用） |
| `ORCHESTRATION_HOST_DIR` | 主機上的專案絕對路徑（Compose 管理功能用） |
| `REMOTE_ORCHESTRATORS` | 遠端 Orchestrator 清單（逗號分隔） |
| `<AGENT>_ORCHESTRATOR_URL` | 個別遠端 worker 的 Orchestrator URL |
| `MAX_FILE_SIZE_MB` | 單檔上傳上限，預設 10 |
| `SESSION_MAX_AGE_DAYS` | 跨主機孤兒 child 的閒置天數，預設 30 |
| `DB_HOST` 等 `DB_*` | 啟用排程與洞察功能的資料庫連線 |

代理人的模型與 provider 設定放在各自的 `agent.json`。密鑰不應寫在提交的 `.env`、Compose 明文或長效共用掛載中，建議改用 Docker secrets 或短效憑證。

## Compose 驗收清單（待辦）

- [ ] 開發／測試／正式 Compose 改由共同 base + override 管理，或以 CI 比對差異。
- [ ] 保留各代理人的獨立對外 port，同時補上 Runner API 的呼叫者認證與 Session 授權。
- [ ] Orchestrator 等待必要代理人 healthy，或明確進入 degraded 模式。
- [ ] Runner 與專用背景程序都以非 root UID 與嚴格 umask 執行。
- [ ] 若保留代理人來源共用讀寫，需具備變更稽核、備份、回滾與並行寫入保護；認證與密鑰不對 shell 暴露。
- [ ] 每個掛載都有負責人、讀寫理由與備份／清除政策。
- [ ] Docker socket 改經受限 proxy 或移除。
- [ ] 可區分 liveness／readiness／degraded。
- [ ] graceful drain、取消、釋放流程已測試。
- [ ] image 與依賴使用固定版本或 digest。
