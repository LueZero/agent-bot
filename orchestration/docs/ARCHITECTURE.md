# 架構文件

## 主需求

- **多使用者**：多人可同時登入，每人只看到自己的對話記錄，互不干擾。
  
- **多代理人**：系統內可同時存在多個不同 Docker 容器 AI 代理人（如通用助手、程式專家），各自獨立運行、可個別擴充。

- **跨主機代理人**：代理人可部署在不同機器上，使用者感受不到差異，前端統一透過協調者存取。

- **代理人互相協作**：代理人在處理任務時可以把子任務交給另一個代理人，等結果回來再繼續，本機或跨主機皆可。

- **會話管理**：使用者可自由建立、刪除、切換與不同代理人的對話，重新整理後歷史仍在，包含跨主機也可以管理。

- **檔案上傳與下載**：使用者可上傳檔案給本機代理人或是跨主機代理人參考，代理人產生的檔案也可直接下載。委派給其他代理人時，上傳的檔案同樣可被讀取。

- **即時串流回應**：AI 回應邊生成邊顯示，包含思考過程和工具使用情形，不需等全部完成才看到內容。

## 整體架構

```
pi/web  (${WEB_PORT:-15174} Vite dev / Docker: 80)
        │
        ├─ /api/*                  → pi/api  (${API_PORT:-8000})    [會員/JWT]
        └─ /api/orchestration/*    → Orchestrator                   [代理人/會話]
               Vite proxy / nginx proxy: strip /api/orchestration prefix
                        │
                        ▼
         Orchestrator  (本機: ${PORT:-9000} / Docker host: ${PORT:-9000} / container: 9999)
          ├── AgentRegistry     ← 掃描 agents/ 目錄，載入 agent.json
          ├── SessionStore      ← data/sessions/sessions.json（metadata only）
          ├── FileService       ← data/workspace/uploads/<userId>/
          └── A2ARouter         ← 本機 + 遠端跨主機

                        │  HTTP proxy（依 SessionRecord.agentEndpoint）
                        ▼
                   agent-main
           endpoint: agents/main/agent.json
           （本機 dev port: 9999 / Docker host: 10001 / container: 9999）
              └─ pi SDK AgentSession（多 session 共存）
```

> **Docker 模式 endpoint 自動改寫**：AgentRegistry 在偵測到 `/.dockerenv` 時，
> 將 `localhost` endpoint 自動改寫為 `http://agent-{id}:9999`（Bridge 網路內部名稱）。

---

## PORT 對照

| 服務 | 本機開發 port | Docker host port | 容器內 port |
|------|-------------|-----------------|------------|
| web | `${WEB_PORT:-15174}`（Vite dev server）| `${WEB_PORT:-15174}:80`（nginx）| `80` |
| api | `${API_PORT:-18000}` | `${API_PORT:-8000}` | 同左 |
| orchestrator | `${PORT:-9000}` | `${PORT:-9000}` | `9999` |
| agent-main | `agent.json → endpoint` | `10001` | `9999` |
| agent-example-a | `agent.json → endpoint` | `10002` | `9999` |
| agent-example-b | `agent.json → endpoint` | `10003` | `9999` |
| agent-remote | `agent.json → endpoint` | 依遠端部署決定 | `9999` |

> **本機開發**：Orchestrator 讀取 `PORT` env，預設 `9000`。  
> **Docker 部署**：orchestrator host port 由 `${PORT:-19000}` 決定，容器內固定 `9999`。  
> **Agent endpoint**：從 `agents/<id>/agent.json` 的 `endpoint` 欄位讀取，本機開發可自訂，Docker 模式下自動改寫為 `http://agent-{id}:9999`。

---

## 呼叫模式與 Session 邊界

系統支援三種呼叫模式：

| 模式 | 入口 | Session / userId 控制 | 適用情境 |
|------|------|----------------------|----------|
| 前端受控呼叫 | `pi/web → Orchestrator /api/* → Agent Runner` | Orchestrator 驗證 JWT，使用 `SessionStore.userId` 控制 session、檔案與 workspace | 一般多使用者 UI |
| 本機直接呼叫代理人 | `client → Agent Runner :10001~10008` | 呼叫方需自行帶入/管理 `sessionId` 與 `userId`；不經 Orchestrator 的會員 JWT 檢查 | 本機工具、維運腳本、開發測試 |
| 代理人委派 / 跨主機 | `Agent Runner → Orchestrator /a2a/* → local/remote Agent` | 使用 `A2A_SHARED_SECRET` 識別節點，並透過 `X-Forwarded-User` 傳遞原始 userId | agent-to-agent delegation |
| 子代理人（Subagent）| `Agent Runner 內部 → spawn child pi CLI`（同容器）| 子進程綁定父 session 的一次 tool call；父 session userId/workspace 隔離不受影響；子 session 不受 Orchestrator 管理 | 任務內角色分工（規劃師、偵察員）|

「本機直接呼叫代理人」是刻意保留的便利設計，可以獨立使用 runner；但它和「Orchestrator 精準控管多使用者 session」是不同安全邊界。若 agent runner 的 host port 對外開放，外部呼叫可以繞過 Orchestrator 的 JWT、角色、session owner 檢查，直接建立或恢復 runner session。因此生產環境若需要開放 direct runner，應額外加上 runner 專用 secret、反向代理白名單、內網限制，或確保呼叫方本身就是可信任的內部服務。

Orchestrator 管理的 session 仍以 `SessionStore` 為準；前端、檔案、workspace 下載/刪除與跨主機 proxy 都應先確認 request userId 與 session owner 相符。若 API 明確指定 `agentId`，建議找不到該 participant 時回傳 `404`，不要 fallback 到主 session，避免訊息送到錯誤代理人。

---

## 多使用者連線管理

### Rate Limiting

| 範疇 | 策略 | 上限 |
|------|------|------|
| `/api/*` 一般 API | **JWT user ID** 為 key（個人獨立配額，辦公室 NAT 不互干擾）| 1000 req / 15 min |
| `/auth/token` | IP 為 key（防暴力破解 API Key）| 30 req / 15 min |
| `/a2a/*` 代理人內部呼叫 | **完全豁免**（A2A 已由 `A2A_SHARED_SECRET` 保護） | — |
| `/health` | **完全豁免** | — |

### WebSocket 連線管理

- 每個連線以 URL query `token` 解析出 JWT user ID 追蹤（fallback 到 IP）
- 每位使用者最多 6 條 WS（多分頁合理使用）；無 token 時 IP fallback 上限 30
- 頁面重整時超出限額 → 淘汰最舊連線（LIFO），防止殭屍連線累積
- 使用 native WebSocket `ping` / `pong`（協定層），搭配 `isAlive` 旗標：
  - 每 20 秒送出 native ping
  - 若上次 ping 無 pong 回應 → `ws.terminate()` 主動切斷死連線
  - 避免應用層 `ws.send({ type: 'ping' })` 在 Vite dev proxy 觸發 ECONNABORTED

### SSE 串流穩定性

- 所有 `res.write()` 統一透過 `safeSend()` 包裝（`writableEnded` 檢查 + try-catch）
- `pipeSSE()` 同時監聽 `req.on('close')` 與 `res.socket?.on('error')`
  - client 斷線立即 `nodeStream.destroy()` → 釋放上游 runner 的 SSE 連線
- HTTP server 設定：`keepAliveTimeout = 65s`、`headersTimeout = 66s`（SSE 長連線過 nginx 反向代理不提前切斷）

### A2A 委派超時階層

```
RUNNER_PROMPT_TIMEOUT_MS（Docker 預設 30 min，每次 prompt 總預算）
  └─ DELEGATE_TIMEOUT_MS（Docker 預設 29 min，delegate tool 單次委派上限）
       └─ A2A streamTimeoutMs（= req.timeoutMs，fallback 270s）
            └─ individual fetch timeout（120s，每次 HTTP 呼叫）
```

**逾時後的資源清理**：
1. `innerAbortCtrl.abort()` → nodeStream 銷毀 → Promise resolve
2. catch 區塊：`POST /sessions/:id/abort` 到下游 runner（5s timeout）
3. 下游 runner `promptProcessingLock.delete(sessionId)` → SESSION_BUSY 鎖釋放
4. 後續委派/重試可正常進行（不再 409 卡住）

---

## 鑑權機制

Orchestrator `/api/*` 依以下順序判斷（`src/middleware/auth.ts`）：

| 優先順序 | 方式 | Header | 備註 |
|---------|------|--------|------|
| 1 | A2A 服務呼叫 | `X-A2A-Secret: <A2A_SHARED_SECRET>` | 跨代理人/跨主機呼叫，可附帶 `X-Forwarded-User` 傳遞原始 userId |
| 2 | API Key 直通 | `Authorization: Bearer <API_KEY>` | userId 固定為 `api-user`；`API_KEY` 為空時停用 |
| 3 | Orchestrator JWT | `Authorization: Bearer <JWT>` | `POST /auth/token` 以 API Key 換取，HS256，30 天有效 |
| 4 | Member JWT | `Authorization: Bearer <JWT>` | pi/api 簽發，以 `MEMBER_JWT_SECRET` 驗簽 |

JWT 使用 **Node.js 內建 `crypto` HMAC-SHA256** 實作（非 jsonwebtoken 套件）。

### A2A 信任模型

A2A 目前是節點級信任：只要 `X-A2A-Secret` 正確，Orchestrator 會接受 `X-Forwarded-User` 作為原始 userId。這不會影響既有本機/跨主機委派流程，但生產環境應把 `A2A_SHARED_SECRET` 視為高權限密鑰，並只在可信 orchestrator/runner 之間使用。

建議後續強化方向：

- `A2A_SHARED_SECRET` 不使用預設值，且每個環境獨立。
- A2A payload 加入 `fromAgentId`、`toAgentId`、`sessionId`、`userId`、`exp` 簽名，接收端驗證 session owner 或 participant。
- 遠端節點只接受允許清單內的 orchestrator URL。
- 不讓一般使用者直接指定任意 `X-Forwarded-User`。

---

## 實作現況

| 需求 | 後端 | 前端 | 備註 |
|------|------|------|------|
| 多使用者隔離 | ✅ | ✅ | JWT / API Key / Member JWT；userId 隔離 session 與工作目錄；Rate limit 以 JWT user ID 為 key（非 IP），每人 1000 req/15min，互不干擾；WS 連線以 JWT user ID 追蹤（每人最多 6 條），/a2a 路由豁免限制 |
| 多代理人 | ✅ | ✅ | AgentRegistry 掃描 agents/；ChatPage 支援切換代理人 |
| 跨主機代理人 | ✅ | ✅ | 統一 session id 設計；前端 AgentsPage 顯示遠端代理人 |
| 代理人互相協作 | ✅ | ✅ | `delegate_agent` 自動帶入 `shareFileIds`；`/a2a/call` 與 `/a2a/call/stream` 共用附件解析；跨主機以經 A2A 驗證的 `X-Forwarded-User` 延續原始 userId；A2A 傳輸層以 `[委派附件]` 附加已驗證路徑，Runner 的 `appendAttachmentHint` 作為非委派入口 fallback；A2A timeout 三層階層（RUNNER_PROMPT > DELEGATE_TIMEOUT > A2A streamTimeout）|
| 子代理人（Subagent）| ✅ | — | `pi-subagents` 套件透過 `additionalExtensionPaths` 載入；`PI_CODING_AGENT_DIR` 由 `AGENT_DIR` 派生；子代理人 `.md` 放於 `agents/<id>/agents/`；詳見 [SUBAGENT.md](./SUBAGENT.md) |
| 會話管理 | ✅ | ✅ | 建立/刪除/列表；JSONL auto-restore；跨主機別除通知所有 participants |
| 即時串流回應 | ✅ | ✅ | SSE pipe；TraceCard 顯示思考/工具/委派過程 |
| 提示模板 | ✅ | ⏳ | Runner `/agent/prompts`；Orchestrator proxy；前端 `/` autocomplete 待實作 |
| 壓縮 | ✅ | ✅ | **Context 保護**：Pi 內建工具使用 SDK 原生輸出限制／分頁；Runner 不通用截斷平台與專案自訂工具；對話歷史最後由 Pi library LLM 摘要壓縮。SSE 提供 `compaction_start/end`；壓縮設定與回應保留區依 `contextWindow` / `maxTokens` 縮放；詳見 [COMPACTION.md](./COMPACTION.md) |
| 檔案上傳與下載 | ✅ | ✅ | session-bound 上傳（`/api/sessions/:id/files`）；跨主機先上傳遠端 FileService，再傳遠端有效 `/shared/...` 路徑；workspace 依 `?agentId=` 路由；`read_shared_file` 直接讀取訊息給定路徑；各 Agent 透過 `agent.json.tools` 明確選用 `write_workspace_file`／`link_workspace_file`，Runner 不強制綁定；圖片 file-card 預設載入預覽，前台不猜測或公開容器實體路徑 |

---

## API 路由總覽

### Orchestrator

| 方法 | 路徑 | 鑑權 | 說明 |
|------|------|------|------|
| GET | `/health` | 無 | 健康檢查 |
| POST | `/auth/token` | 無 | 以 API Key 換取 JWT（30 天）|
| GET | `/api/agents` | JWT/ApiKey | 列出所有代理人 |
| GET | `/api/agents/:id/prompts` | JWT/ApiKey | 取得代理人提示詞模板清單（proxy 到 Agent Runner）|
| POST | `/api/sessions` | JWT/ApiKey | 建立 Session |
| GET | `/api/sessions` | JWT/ApiKey | 列出使用者 Session |
| GET | `/api/sessions/:id` | JWT/ApiKey | Session 詳細 |
| DELETE | `/api/sessions/:id` | JWT/ApiKey | 封存 Session（同步通知所有 participants）|
| POST | `/api/sessions/:id/files` | JWT/ApiKey | Session-bound 上傳（`?agentId=` 路由到正確主機）|
| GET | `/api/sessions/:id/files` | JWT/ApiKey | Session-bound 檔案列表（`?agentId=`；跨主機 proxy）|
| GET | `/api/sessions/:id/files/:fileId` | JWT/ApiKey | Session-bound 下載（`?agentId=`；跨主機 proxy）|
| DELETE | `/api/sessions/:id/files/:fileId` | JWT/ApiKey | Session-bound 刪除（`?agentId=`；跨主機 proxy）|
| GET | `/api/sessions/:id/workspace` | JWT/ApiKey | 工作區檔案列表（`?agentId=` 路由到正確 runner）|
| GET | `/api/sessions/:id/workspace/*` | JWT/ApiKey | 工作區單一檔案下載（`?agentId=`）|
| DELETE | `/api/sessions/:id/workspace/*` | JWT/ApiKey | 工作區單一檔案刪除（`?agentId=`）|
| POST | `/api/messages/send` | JWT/ApiKey | 發送訊息（SSE 串流）|
| POST | `/api/messages/abort` | JWT/ApiKey | 中止指定 session 目前正在執行的 prompt（proxy 到 runner 或遠端 orchestrator）|
| POST | `/api/messages/steer` | JWT/ApiKey | Steering（同步）|
| POST | `/api/messages/follow-up` | JWT/ApiKey | Follow-up |
| GET | `/api/files` | JWT/ApiKey | 檔案列表 |
| POST | `/api/files/upload` | JWT/ApiKey | 一般檔案上傳；可帶 `sessionId` 建立 session-bound 存取 |
| GET/DELETE | `/api/files/:id` | JWT/ApiKey | 檔案下載/刪除 |
| POST | `/a2a/call` | A2A Secret | 代理人互相委派 |

### Agent Runner（`container/runner/src/index.ts`）

| 方法 | 路徑 | 說明 |
|------|------|------|
| GET | `/health` | 健康檢查（agentId, sessions 數, uptime）|
| POST | `/sessions` | 建立 Session |
| GET | `/sessions/:id` | Session 狀態 |
| DELETE | `/sessions/:id` | 關閉 Session |
| GET | `/sessions/:id/messages` | 歷史訊息（JSONL 讀取）|
| GET | `/agent/prompts` | 提示詞模板清單（掃描 AGENT_DIR/prompts/*.md）|
| GET | `/sessions/:id/workspace` | 列出工作區檔案（不依賴 session 在記憶體）|
| GET | `/sessions/:id/workspace/*` | 下載工作區單一檔案 |
| DELETE | `/sessions/:id/workspace/*` | 刪除工作區單一檔案 |
| POST | `/sessions/:id/prompt/stream` | 發送訊息（SSE 串流）|
| POST | `/sessions/:id/prompt` | 同步呼叫（A2A 使用）|
| POST | `/sessions/:id/compact/stream` | 手動壓縮對話（SSE 串流）|
| GET | `/sessions/:id/stats` | 取得 context token／保留額度、active context 活動與最近 prompt 統計（供前台 reload 還原）|
| POST | `/sessions/:id/abort` | 中止目前 prompt；會呼叫 pi AgentSession `abort()` |
| POST | `/sessions/:id/steer` | Steering |
| POST | `/sessions/:id/follow-up` | Follow-up |

### Runner Agent Loop 執行政策

Runner 透過 `container/runner/src/runtime-policy.ts` 與 `session-manager.ts` 集中控制每次 prompt 的 agent loop。政策屬於平台執行層，不寫入各代理人的 `AGENTS.md` 或 Skill。

每次 prompt 都建立全新的 `PromptRunState`，不累計到後續對話：

| 限制 | 預設值 | 行為 |
|------|-------:|------|
| Soft turn 提醒 | 80 | 以 `steer` 在下一個模型回合前要求停止擴張搜尋並以現有證據收斂 |
| 最大模型 turn | 100 | 到達上限後中止本次 prompt；下一則使用者訊息建立新預算 |
| 最大工具呼叫 | 140 | 最終安全硬上限；正常循環應先由模式偵測攔截 |
| 連續相同工具與參數 | 3 次 | 阻擋當下重複呼叫，要求 Agent 反思並改用其他工具或參數；不立即停止 prompt |
| 短工具循環 | 長度 2–4 的模式連續 3 次 | 阻擋觸發循環的當下呼叫，允許 Agent 換方式繼續 |
| 相同連續錯誤 | 3 次 | 進入可恢復狀態；下一次需改用其他工具或實質不同參數 |
| 忽略恢復指示 | 2 次 | 連續再送出被阻擋的相同呼叫才暫停本次 prompt |

重複偵測先進入「可恢復介入」：只阻擋當下問題呼叫，Agent 改用其他工具或實質不同參數後立即解除，同一 prompt 繼續執行。Soft turn 提醒使用 `steer`，會在目前工具批次完成後、下一個模型呼叫前送達；不使用只能等待整個 agent run 結束的 `followUp`。只有忽略指示持續送出同一呼叫，或碰到 turn／tool 硬上限，才設定 `abortReason` 並暫停。Web UI 會提供「確認繼續」；下一則 prompt 建立全新狀態，不會永久鎖住 session。

#### 工具輸出處理

Pi 內建工具輸出由 SDK 原生工具層保護，避免單次讀檔或命令輸出填滿 context：

| 層級 | `read` | `bash` | 行為 |
|------|--------|--------|------|
| Pi 內建工具 | 最多 2,000 行或 50KB，保留開頭 | 最多 2,000 行或 50KB，保留結尾；完整輸出另存暫存檔 | 回傳可接續資訊；`read` 可用 `offset` / `limit` 分頁 |

Runner 不對 Pi 已處理的內建工具結果做第二次截斷。`read` 使用 `offset` / `limit` 接續；`bash` 可依結果中的完整輸出暫存路徑再讀取。

Runner 也不再對平台工具（例如 `delegate_agent`、`read_shared_file`）或 `agents/<id>/tools/*` 載入的專案自訂工具施加通用截斷，也不另存。工具結果原樣交給 Pi；若未來實測需要限制，應依各工具的輸出型態分別設計。

Context 壓縮門檻、回應保留區與 `keepRecentTokens` 會在 Session 建立時依模型 `contextWindow` / `maxTokens` 計算；之後不逐輪改寫。

#### 專案查證補救

`expectsProjectVerification()` 只辨識明確要求確認目前專案、設定、流程、程式碼或路徑的問題。若第一個 turn 完全沒有工具呼叫，Runner 只排入一次 follow-up 查證提醒。一般知識、寫作及不需要專案證據的問題不觸發；這不是全域 `tool_choice: required`。

#### 公開進度與 Final Guard

Agent Runner 透過兩個 session-scoped Pi ExtensionFactory 分開處理：

- `makePublicProgressExtension()`：只在一般 `before_agent_start` 加入精簡、公開的 commentary guidance；短問答不強制固定進度階段。
- `makeFinalResponseGuardExtension()`：在 `agent_end` 依事件順序檢查最後一次 toolCall／toolResult 之後是否有非空白 Assistant text；沒有時只排入一次隱藏 finalization，並在該補答回合的 `tool_call` 阻擋新工具。

工具前的 Assistant text 是 commentary，不能單獨滿足 final。補答仍沒有可顯示文字時，Runner 回傳 `EMPTY_FINAL_RESPONSE`。兩個 extension 都不使用 `session_before_compact`、`session_compact`、`firstKeptEntryId` 或 compaction summary，詳見 [需求 00002 設計規格](./requirements/00002/DESIGN-SPEC.md#6-需求-3final-answer-保證)。

#### 完整執行紀錄與重播

每個 Agent 的 Pi session JSONL 是唯一紀錄來源。`GET /sessions/:id/messages` 保留 Assistant `thinking`、`text`、`toolCall` 與 `toolResult`，並回傳 entry ID、`entryId:contentIndex` block ID、sequence 與 `toolCallId`。Web 的即時 SSE 與歷史資料都交給 `AgentExecutionBlocks`，依 block 原順序呈現；thinking 與大型工具結果可收合，但內容不會從 History API 移除。Main 只保留既有精簡委派進度，Target Agent 的完整紀錄仍位於自己的 `sessionId + agentId`。

#### Sampling

Runner 在 Pi SDK 的 `before_provider_request` hook 顯式加入 sampling：execution 使用 temperature `0.1`、analysis 使用 `0.2`、design 使用 `0.3`，`top_p` 均為 `1`。單次輸出上限為 execution/design `12288`、analysis `8192` tokens，且不會高於 `agent.json.maxTokens` 或 provider payload 原值。`agent.json` 的 `temperature`、`topP` 可覆寫 sampling，但不改變 Skill 或代理人職責。

Provider hook 只改寫 adapter 原本已產生的欄位：輸出上限支援 `max_tokens`、`max_completion_tokens`、`max_output_tokens`；sampling 只在 payload 已有 `temperature`、`top_p` 或 `topP` 時調整。Runner 不把 OpenAI 欄位硬塞進 Anthropic、Google、Responses 或 Copilot payload；未出現的欄位交由 Pi provider adapter 管理。

單次輸出限制只約束一個 provider request，不代表整個任務只能輸出 4K／8K。工具型任務可跨多個 turn 繼續；平台不另設任務累積 GEN TOKENS 硬上限。Design 使用 8K，避免完整架構／規格在單次最終回覆中過早截斷。

#### 暫停與接續契約

若重複循環／錯誤在可恢復介入後仍連續忽略指示，或達最大 turn／工具硬上限，Runner 才將本次 prompt 標記為 `paused`，在 `done` 事件回傳 `continuation.canContinue=true`、停止原因與接續指示。Session 訊息、工具結果及工作區變更都保留；使用者確認後以同一 session 開始下一個 prompt，取得新的回合／工具安全額度。

委派沿用主 session ID。委派結束以 `delegate_status` 的 `success`／`needs_confirmation` 兩種狀態交接；有效狀態工具結果帶有 `terminate: true`，Pi SDK 會立即結束該次委派，避免模型在下一回合重複回報。若被委派 Agent 因執行政策暫停且來不及提交狀態，`delegate_agent` 會合成 `needs_confirmation`，記錄停止原因及剩餘工作，禁止主 Agent 在同一回合跳到下一位代理人；下一則使用者確認後可再次委派同一 Agent，從其既有 session 歷史接續。

#### Context 使用量

Runner 的 `done` 事件分開回傳 `contextBudget` 與 `taskBudget`。`contextBudget.usedTokens` 是最後一次模型請求的實際 context fill，不是歷史 input token 累計；`reservedTokens` 與壓縮策略使用同一公式。

`GET /sessions/:id/stats` 供頁面 reload／Session 或 Agent 切換時還原：

- `contextUsage`：目前 token fill。
- `contextBudget`：`reservedTokens` 與 `usableTokens`。
- `activeContextActivity`：`session.messages` 中的訊息、Assistant、toolCall、toolResult 與工具錯誤數。
- `lastPromptActivity`：JSONL active branch 最後一筆 user message 之後的回合、工具、結果與錯誤數；沒有 user prompt 時為 `null`。

Web 不需送新提示詞即可還原上述資訊。進度條以完整 context window 為分母，斜線區域表示預留回應空間；「目前上下文」與「上一輪」分開顯示，避免把 active context 累計與單輪 runtime budget 混為一談。

#### 結構化觀測事件

Runner agent log 額外輸出單行 JSON：`prompt_start`、`provider_request`、`tool_call`、`turn_end`、`verification_retry`、`agent_end`。事件用於分析證據取得與工具迴圈；不得記錄 API key 或完整 system prompt。

#### 完整 Provider Request 除錯日誌

需要確認 Pi SDK 實際送出的 system prompt、歷史訊息、工具 Schema 與 sampling 時，可暫時設定：

```env
RUNNER_LOG_FULL_PROVIDER_REQUESTS=true
```

Runner 會在 `before_provider_request` hook 完成 sampling 注入後，將最終 payload 寫入獨立的每日 JSONL：

```text
RUNNER_LOGS_DIR/<agentId>-provider-requests-YYYY-MM-DD.jsonl
```

每筆紀錄包含 `timestamp`、`agentId`、`sessionId`、`turn` 與完整 `payload`。此檔案不使用 LM Studio 的顯示截斷，因此可直接搜尋 `PLATFORM_RESPONSIBILITY_HINT`、`SKILL_ACTIVATION_HINT`、`SECURITY_BOUNDARY` 或實際 workspace 路徑。

常見 Authorization、API key、token、password、secret 與 cookie 欄位會遞迴替換為 `[REDACTED]`。除遮蔽敏感欄位外，payload 文字不截斷；寫檔失敗只記錄 `provider_request_log:failed`，不阻擋模型請求。

開關接受 `1/true/yes/on` 與 `0/false/no/off`（不分大小寫）。無效值會在 Runner 啟動時寫入明確警告並採用 `false`；啟動訊息也會顯示功能是 `enabled` 或 `disabled` 及實際目錄。修改 Compose `.env` 後必須重新建立 Runner container 才會套用。

這是高資料量除錯功能，預設及生產環境必須保持 `false`。完成觀察後應關閉開關並重新建立 Runner container。

---

## Docker Compose 服務

| 服務 | 容器名稱 | Host Port | 容器 Port | 薄註 |
|------|---------|-----------|---------|------|
| `agent-base` | —（build only）| — | — | |
| `agent-main` | `agent-main` | `10001` | `9999` | |
| `agent-example-a` | `agent-example-a` | `10002` | `9999` | 範例專業代理人 |
| `agent-example-b` | `agent-example-b` | `10003` | `9999` | 範例專業代理人 |
| `agent-remote` | 依遠端部署命名 | 依環境決定 | `9999` | 跨主機選用 |
| `orchestrator` | `orchestrator` | `${PORT:-9000}` | `9999` | |
| `api` | `api` | `${API_PORT:-8000}` | `${API_PORT:-8000}` | 独立 compose |
| `web` | `web` | `${WEB_PORT:-15174}` | `80` | 独立 compose |

### Volume Bind-Mount

每個 agent 容器（以 `main` 為例）：

| 容器路徑 | Host 路徑 | 權限 |
|---------|---------|------|
| `/agent-config` | `./agents/main` | `:ro` |
| `/workspace` | `./data/workspace/agents/main` | 讀寫 |
| `/sessions` | `./data/sessions/agents/main` | 讀寫 |
| `/shared` | `./data/workspace/uploads` | `:ro` |
| `/home/node/.pi/agent` | `${USERPROFILE}/.pi/agent` | 讀寫（GitHub Copilot OAuth）|

每個 Runner 容器只承載一個 Agent。建立 Session 時，Runner 會建立：

```text
/workspace/<userId>/agent-config/   # 真正可寫的使用者 Agent 根
├─ AGENTS.md -> /agent-config/AGENTS.md
├─ skills    -> /agent-config/skills
├─ app/src   -> /agent-config/app|src
├─ output/                              # 使用者實體目錄
├─ files/                               # 使用者實體目錄
└─ temp/                                # 使用者實體目錄
```

`/agent-config` 的 bind mount 維持 `:ro`，不再以巢狀 mount 將 `app/src` 改為
可寫。Pi SDK 的 `cwd` 與 `agentDir` 都設定為使用者的 `agent-config`，因此能
在同一層看到完整 Agent 設定與專案；一般產出及意外建立的根目錄檔案則只存在
使用者 workspace，不會同步回 `agents/<id>`。Agent 來源目錄保留 `app`、
`src` 等原始名稱直接呈現，不另外建立 `project` alias。

Orchestrator：

| 容器路徑 | Host 路徑 | 權限 |
|---------|---------|------|
| `/app/data/sessions` | `./data/sessions` | 讀寫 |
| `/app/data/uploads` | `./data/workspace/uploads` | 讀寫 |
| `/app/agents` | `./agents` | `:ro` |

---

## 代理人設計與配置

> 詳細說明請參閱 [AGENT.md](./AGENT.md)，涵蓋：
> - 新增代理人快速流程
> - `agent.json` 完整欄位參考
> - 模型配置（雲端 / 地端、Provider 一覽、apiKey 寫法）
> - `AGENTS.md` 系統提示機制
> - 技能（Skills）正確格式與新增方式
> - 自訂工具（Custom Tools）開發
> - Dockerfile 容器擴充
> - Thinking / Reasoning 思考模式
> - 本機代理人 docker-compose 範例
> - 跨主機代理人 `remoteOrchestrator` + `isSelf` 判斷邏輯

## 壓縮策略

自動 / 手動壓縮、模型適配、截斷偵，請參閱 [COMPACTION.md](./COMPACTION.md)。

---

## 子代理人

子代理人是在**同一容器內**以子進程方式執行的角色代理人，與跨容器的 `delegate_agent` 互補：

| 維度 | `delegate_agent` | `subagent` |
|------|-----------------|------|
| 通訊方式 | HTTP RPC（A2A）| 容器內 spawn 子 `pi` 進程 |
| 通訊對象 | 其他容器 | 同容器定義的角色（規劃師、偵察員…）|
| Orchestrator 可見 | ✅ | ❌（子 session 對前台透明）|
| userId 隔離 | ✅（A2A 傳遞 X-Forwarded-User）| ⚠️ 父 session workspace 繼承，但子 session 存放路徑不分 userId |

---

## 會話洞察與排行榜

功能讓使用者在完成一段 AI 對話後，觸發 AI 對整段對話（包含所有參與的多代理人）進行分析，產生結構化洞察，請參閱 [LEADERBOARD.md](./LEADERBOARD.md)。

---

## 資訊安全政策

資安防禦架構，涵蓋 Prompt Injection 防禦、鑑權機制、速率限制及生產部署安全要求，請參閱 [SECURITY.md](./SECURITY.md)。

---

### 多使用者兼容性摘要

- **父 session 層級完全隔離**：runner `sessions` Map 以 `sessionId` 為鍵，每個 `SessionEntry` 綁定 `userId`，不受子代理人影響
- **子進程功能隔離**：並發呼叫各有唯一 sessionId，不互相干擾執行結果
- **子 session 資料路徑共享**：子進程 JSONL 存於 `/home/node/.pi/agent/sessions/`（host bind-mount），不依 userId 分組
- **workspace 繼承**：`defaultContext: fork` 時子代理人繼承父 session 的 `cwd`（已含 userId 分隔）

### 壓縮機制

子代理人進程有獨立 context window，與父 session 完全解耦：
- 父 session 只收到子代理人的**純文字工具結果**，不膨脹父 session context
- 子代理人壓縮設定由其 `.md` frontmatter 的 `model:` 欄位或 host `~/.pi/agent/settings.json` 決定
- **不繼承**父代理人 `agent.json` 的 `contextWindow` / `maxTokens`

> 詳細說明、完整 `.md` 格式與範例，請參閱 [SUBAGENT.md](./SUBAGENT.md)。

---

## 環境變數參考

### Orchestrator（`src/config.ts`）

| 變數 | 預設值 | 說明 |
|------|--------|------|
| `PORT` | `9000` | 本機 HTTP 監聽 port |
| `HOST` | `0.0.0.0` | 監聽位址 |
| `JWT_SECRET` | `dev-secret-change-me` | Orchestrator JWT 簽名密鑰（**生產必填**）|
| `MEMBER_JWT_SECRET` | 同 `JWT_SECRET` | 驗證 pi/api 會員 JWT 用（secret 不同時另設）|
| `API_KEY` | —（空字串）| API Key 直通鑑權（空字串=停用）|
| `A2A_SHARED_SECRET` | `dev-a2a-secret` | A2A 呼叫共享密鑰（**生產必填**）|
| `UPLOAD_ROOT` | `data/workspace/uploads` | 檔案上傳根目錄（相對於專案根）|
| `MAX_FILE_SIZE_MB` | `10` | 單檔上傳大小限制（MB）|
| `SESSION_ROOT` | `data/sessions` | Session metadata 目錄 |
| `SESSION_MAX_AGE_DAYS` | `30` | Session 自動清除天數 |
| `ORCHESTRATOR_BASE_URL` | `http://localhost:${PORT}` | 對外 URL（A2A 回呼用）|
| `REMOTE_ORCHESTRATORS` | —（空字串）| 遠端節點 URL，逗號分隔 |

### Agent Runner（`container/runner/src/index.ts`）

| 變數 | 預設值 | 說明 |
|------|--------|------|
| `PORT` | `3000`（runner 預設）/ `9999`（Docker Compose 指定） | HTTP 監聽 port |
| `AGENT_ID` | `default` | 代理人 ID（需與 `agents/` 目錄名稱一致）|
| `AGENT_DIR` | `./agent-config` | 唯讀 Agent 正式來源；Runner 由此建立每位使用者的 Agent view |
| `SESSIONS_DIR` | `./sessions` | JSONL 對話檔目錄 |
| `WORKSPACE_DIR` | `./workspace` | 使用者工作區基底；SDK 實際使用 `<userId>/agent-config` |
| `ORCHESTRATOR_URL` | `http://orchestrator:9000`（Docker）/ `http://localhost:9000`（本機）| A2A 回呼 Orchestrator URL；容器內偵測到 `localhost` 且在 Docker 中時自動改寫為 `host.docker.internal` |
| `A2A_SHARED_SECRET` | `dev-a2a-secret` | A2A 鑑權密鑰（需與 Orchestrator 一致）|
| `RUNNER_LOGS_DIR` | `/logs/agents/<agentId>` | Agent 事件日誌目錄；Docker Compose 會為每個 agent 指定獨立子資料夾 |
| `RUNNER_LOG_FULL_PROVIDER_REQUESTS` | `false` | 除錯開關；開啟後將送往模型前的完整 payload 寫入獨立 JSONL。包含完整 system prompt、messages、tools 與 sampling；常見密鑰欄位會遮蔽。生產環境應保持關閉 |
| `RUNNER_PROMPT_TIMEOUT_MS` | 程式 `300000`；Docker `1800000` | 單次 prompt 最長執行時間（5／30 分鐘）；逾時會取消 compaction 並呼叫 AgentSession `abort()`，設為 `0` 可停用 |
| `RUNNER_COMPACTION_TIMEOUT_MS` | `300000` | 自動／手動壓縮獨立 watchdog（5 分鐘）；只在 `compaction_start` 後計時，設為 `0` 可停用 |
| `DELEGATE_TIMEOUT_MS` | 程式 `270000`；Docker `1740000` | `delegate_agent` HTTP timeout（4.5／29 分鐘）；略小於 Runner prompt timeout，避免委派層長時間占住上游 |

> **模型 / Provider 設定**：所有模型相關設定（provider, model, apiKey, baseUrl, compat...)全部放入 `agents/<id>/agent.json`，Runner **不讀取任何模型 env**。  
> API Key 若要從 env 引用，在 `agent.json` 使用 `"apiKey": "env:VAR_NAME"` 語法。
> Sampling 可選填 `temperature` 與 `topP`；省略時由 Runner 依 execution / analysis / design 任務分類套用平台預設值。

> **Runner 建置說明**：`container/runner` 的依賴與型別以容器建置流程為準；本機若未在 runner 目錄獨立 `npm install`，直接執行 runner build 可能會因 package declaration 不完整而失敗。Orchestrator 的本機 typecheck 仍以專案根目錄 `npm run typecheck` 為準。
