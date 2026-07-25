# 需求審查報告

> 審查日期：2026-06-12（更新：2026-06-12）

---

## 需求 1：本機每個代理人直接訪問

> 前台點擊預設代理人訪問，SESSION 是獨立創建並依據使用者

### 設計

- `POST /api/sessions { agentId }` → SessionStore 生成 `sessionId`（nanoid 16碼），帶 `userId` 隔離
- `agentEndpoint` 存入 SessionRecord，後續訊息全部代理到此 runner
- 每個使用者的上傳路徑 `/data/workspace/uploads/<userId>/`，Runner 的 Pi `cwd`／`agentDir` 為 `/workspace/<userId>/agent-config/`

### 狀態：✅ 符合

---

## 需求 2：委派代理人（本機/跨主機）

> 前台點擊預設呼叫委派專業程式代理人，SESSION 依據當前選取代理人創建傳遞給委派代理人去創建，並且每次訪問都會帶這組

### 設計

- Agent 呼叫 `delegate_agent` 工具 → `POST /a2a/call { fromSessionId, toAgentId, prompt, shareFileIds? }`
- `A2ARouter._callLocal` 用 `fromSessionId` 在目標 runner 建立/接續 session
  - 目標 runner 若已有此 ID → 回傳 `existing`，直接續上歷史記錄
  - 委派完成後 A2ARouter 在 SessionStore 建立委派代理人獨立 SessionRecord，刪除時以 sessionId 找全部記錄一併清理
- **跨主機委派**：agent.json 有 `endpoint`（遠端 runner URL）時，`A2ARouter` 會走 `_callLocal` 直打遠端 runner（不繞回遠端 Orchestrator），遠端站點 runner 能 auto-restore session

### 委派後的 SESSION 顯示與路由

A2ARouter 委派完成後，目標 agentId 在 SessionStore 建立**獨立 SessionRecord**（同一個 sessionId，不同的 agentId）。

- **前台切換到該代理人**：`GET /api/sessions?agentId=coder` 直接找到 `agentId: "coder"` 的 SessionRecord，無需 participants 機制
- **後續訊息路由**：`POST /api/messages/send { sessionId, message, agentId: "coder" }` → orchestrator 用 `getByAgent(sessionId, "coder")` 找到 coder 的記錄，取得其 `agentEndpoint` 路由到正確 runner

### delegate_agent 可用代理人動態查詢

Runner 啟動時向 orchestrator 的 `/a2a/agents` 查詢可委派代理人列表，動態組建工具 description。AI 看到的是實際已註冊的代理人，不會猜測或呼叫不存在的 agent。

### 委派完成狀態與續派控制

- 所有被 `delegate_agent` 委派的代理人完成工作時，只能回報 `success` 或 `needs_confirmation`，並提供摘要；後者必須提供剩餘或待確認事項。工具由 Runner 自動注入。
- `delegate_agent` 在 A2A 任務訊息中附加本次交接協議，不依賴修改目標代理人的 system prompt、`AGENTS.md` 或 skill。
- `success` 代表本次委派已完整完成；`needs_confirmation` 代表 Main 必須停止本回合後續委派，先將剩餘事項交由使用者決定。
- 有效狀態回報必須立即終止該次委派，避免模型在工具結果後重複回報；無效回報可由代理人修正。
- 若委派對象未成功呼叫 `delegate_status`、狀態工具執行失敗，或狀態後仍有其他工具呼叫，路由不得從一般回覆文字推測完成度，必須視為 `needs_confirmation` 並禁止本回合續派。目標 Runner 明確回傳政策型 `paused + continuation` 時，應保留可沿用同 Session 接續的資訊。
- 路由可讀取舊版三狀態資料供滾動升級或舊 Session 重播，但新工具介面不得再公開舊狀態與 `canProceedNext`。
- 使用者確認仍由 Main 的既有 session 對話處理；委派代理人的獨立 session 不直接銜接前端詢問流程。

### 狀態：✅ 符合（已更新實作）

---

## 需求 3：直接訪問跨主機代理人

> 前台點擊 遠端站點 代理人直接訪問，SESSION 要在遠端協調者處理，但本機要能管控到去刪除或新增

### 設計

- `POST /api/sessions { agentId: "remote-agent" }` → Pi 先生成 `sessionId`，帶給 遠端站點 `POST /api/sessions { agentId, sessionId }`
- Pi SessionRecord：`{ remoteOrchestrator: "http://remote-agent:9001" }`（無 agentEndpoint）
- 遠端站點 SessionRecord：`{ agentEndpoint: "http://localhost:8011" }`（用傳入的 sessionId 建立）
- 訊息/workspace/歷史都由 Pi proxy 到 遠端站點 → 遠端站點 proxy 到 remote-agent-runner

### 「各管各的」說明

Pi 和 遠端站點 各有一筆 sessions.json 記錄，這是**路由必要的**（不是設計缺陷）：
- Pi 需要知道「session 1234 → 轉到 遠端站點」
- 遠端站點 需要知道「session 1234 → 打 remote-agent-runner:8011」

兩端**不會不同步**：刪除時 Pi 通知 遠端站點，遠端站點 清自己的記錄及 JSONL；兩端用同一個 sessionId。

### 狀態：✅ 符合

---

## 需求 4：檔案上傳與委派附件

### 需求 4.1：委派時的附件

> 委派對象本機就直接讓目標代理人可讀取檔案、若是跨主機必須把檔案拋過去對方那邊

**本機委派（/shared 共用 mount）**：
Pi 和本機 runner 挂載同一個 `/shared` 目錄，不需物理複製。直接計算 `containerPath = /shared/<storagePath>`，帶進 runner prompt 中。

**跨主機委派（遠端站點 runner 在遠端）**：
讀取本機 FileService 檔案 → `POST <remote-orchestrator>/api/files/upload` 上傳到遠端 → 取得遠端 `fileId` 和 `storagePath` → 計算遠端 `containerPath` 帶進 runner prompt。

#### 狀態：✅ 符合

#### 設計

- Agent 呼叫 `delegate_agent { prompt }` — **`shareFileIds` 由 delegate tool 自動注入，AI 不需手動指定**
- `tools/delegate.ts`：`getSessionAttachments(fromSessionId)` 取得當次 prompt 所有附件 fileId，自動合併後帶入 POST `/a2a/call/stream`
- `a2a.ts` 處理 `shareFileIds`（userId 從 `X-Forwarded-User` header，沒有時 fallback 到 `sessionStore.get(fromSessionId)?.userId`）：
  - **本機目標**：Pi 的 `/shared` 與 runner 的 `/shared` 是同一個 mount，直接計算 `containerPath = /shared/<storagePath>`
  - **跨主機目標**：讀取檔案內容，上傳到遠端 `POST /api/files/upload`，取得遠端 `fileId` 和 `storagePath`，計算 `containerPath = /shared/<remoteStoragePath>`
- `/a2a/call` 與 `/a2a/call/stream` 共用附件解析；兩種情況都填入 `resolvedAttachments`，並在解析完成後把真實路徑以 `[委派附件]` 附加到委派提示詞
- A2ARouter 將同一份 `message` 與 `resolvedAttachments` 帶進 Runner；Runner 偵測到 `[委派附件]` 時不重複附加，非委派入口則由 `appendAttachmentHint()` 補上附件提示
- AI 以 `read_shared_file` 直接讀取訊息或 `[委派附件]` 提供的確切 `/shared/...` 路徑；不提供 `list_shared_files`，也不由 `OperationalResourceLoader` 注入工具操作提示

#### 狀態：✅ 符合（2026-06-12 更新實作）

---

### 需求 4.2：直接訪問跨主機代理人時上傳

> 直接訪問跨主機代理人：就直接上拋到遠端主機那邊協調者去對應

#### 設計

- `POST /api/sessions/:id/files (multipart)` → Pi 查 SessionRecord
  - 若有 `remoteOrchestrator`：proxy 上傳到遠端 `/api/files/upload`，登記 `fileRegistry[fileId] = { location: 'remote', remoteFileId, originalName, mimeType, sizeBytes }`（快取 metadata）
  - 若無（本機）：存到 Pi FileService，登記 `{ location: 'local', originalName, mimeType, sizeBytes }`
- 發訊息時（`/api/messages/send`）查 `fileRegistry`：若是 remote 則用 `remoteFileId` 打 遠端站點，遠端站點 本地有此檔案能讀取
- **前台檔案面板**：`GET /api/sessions/:id/files?agentId=` 依 session 屯回對應檔案（跨主機自動 proxy 到遠端），前台切換 session 時檔案面板會自動更新
- 前台**必須使用** `POST /api/sessions/:id/files?agentId=` 而不是 `POST /api/files/upload`，才能觸發跨主機路由
- 所有 files 端點（POST/GET 列表/GET 下載/DELETE）均支援 `?agentId=`，使用 `sessionStore.getByAgent()` 精確定位正確的跨主機 SessionRecord（B14 修復）

#### 狀態：✅ 符合（已更新實作，2026-06-12 補 ?agentId= 路由）

---

## 需求 5：SESSION 管理精確

> 跨主機我覺得本機應該不需要各自管各自的

### 設計

兩端 sessions.json 各記一筆是**路由必要結構**（見需求 3 說明），但以下機制確保「精確管理」：

| 操作 | 行為 |
|------|------|
| 建立 session | Pi 生成唯一 sessionId，帶給所有參與方使用（統一 ID，不會有衝突） |
| 刪除 session | Pi 通知所有同 sessionId 的 SessionRecord 各自對應的 runner/remoteOrchestrator 刪除；`sessionStore.delete(id)` 清除全部記錄 |
| Runner 重啟 | auto-restore：JSONL 還在就恢復，session 歷史不丟失 |
| 跨主機孤兒 | 無法孤兒：建立時 Pi 先建，若遠端失敗則 rollback Pi 記錄 |
| 本機孤兒 | 無法孤兒：本機 runner 失敗（回應錯誤或無法連線）均會 rollback Pi session 記錄 |

#### 狀態：✅ 符合

---

## 需求 6：工作區依代理人路由

> 委派後前台切換到 coder 代理人，「檔案輸出區」面板應顯示 coder 的工作區，而非 default

### 設計

- `GET /api/sessions/:id/workspace?agentId=coder` → `sessionStore.getByAgent(id, "coder")` 找到 coder 的 `agentEndpoint` → 代理到 coder runner 的 `/workspace`
- Runner workspace endpoint 不再依賴 session 在記憶體（runner 重啟後也能列出檔案）
- 前台呼叫時帶入 `activeSession.agentId`（`SessionListItem.agentId` 已有此欄位）

### 狀態：✅ 符合（2026-06-12 實作）
