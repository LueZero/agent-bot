# 設計規格 00001：代理人直接對話、委派與檔案交付

本文件說明 [REQUIREMENT.md](REQUIREMENT.md) 的需求如何實作。讀者為開發與維運人員。測試結果見 [TEST-REPORT.md](TEST-REPORT.md)。

## 目錄

1. [整體架構](#1-整體架構)
2. [Session 與身分](#2-session-與身分)
3. [直接對話](#3-直接對話)
4. [委派流程](#4-委派流程)
5. [平行委派與准入控制](#5-平行委派與准入控制)
6. [被委派者的工具與 subagent](#6-被委派者的工具與-subagent)
7. [檔案：附件與產出](#7-檔案附件與產出)
8. [Run、逾時與取消](#8-run逾時與取消)
9. [唯一執行政策設定](#9-唯一執行政策設定)
10. [模型容量](#10-模型容量)
11. [Session 保留、刪除與清理](#11-session-保留刪除與清理)
12. [前端行為](#12-前端行為)
13. [健康檢查](#13-健康檢查)
14. [錯誤碼一覽](#14-錯誤碼一覽)
15. [限制與部署驗收](#15-限制與部署驗收)
16. [自動化驗證](#16-自動化驗證)

## 1. 整體架構

```text
主機 A                                             主機 B
┌──────────────────────────────┐   HTTP + 服務密鑰   ┌──────────────────────────────┐
│ Web 前端                     │                    │                              │
│   │                          │                    │                              │
│ Orchestrator A ──────────────┼── /a2a/call/stream ┼─▶ Orchestrator B             │
│   │  Session / 檔案 / 政策    │◀── 串流事件與產出 ──┼──  Session / 檔案 / 政策      │
│   ├─▶ Runner main            │                    │   ├─▶ Runner worker-b        │
│   └─▶ Runner worker-a        │                    │   └─▶ ...                    │
└──────────────────────────────┘                    └──────────────────────────────┘
```

- **Orchestrator**：對外 API、Session 索引、檔案服務、委派路由、執行政策。
- **Runner**：每個代理人容器內執行 pi agent，保存對話 JSONL 與工作區。
- 委派工具（`list_agents`、`delegate_agent`、`delegate_parallel`）由 Runner 的擴充提供，實際呼叫都送回本機 Orchestrator 的 `/a2a/*`，再由 Orchestrator 決定送往本機 Runner 或遠端 Orchestrator。
- 跨主機時兩台 Orchestrator 各自保存 Session 索引；Runner 不直接對外連線。

## 2. Session 與身分

### 2.1 Session 種類

| mode | 建立方式 | 可委派 | 前台 |
|---|---|---|---|
| `direct` | 使用者建立 | 是 | 可對話 |
| `delegated` | 委派時自動建立 | 否 | 唯讀 |

### 2.2 child Session ID

- 由 `makeChildSessionId(父 SessionId, 目標代理人 ID)` 產生，格式為 `父ID~<base64url(目標)>`。
- 同一個父 Session 對同一目標永遠得到同一個 ID，因此多次委派共用同一段歷史。
- 委派給自己時目標相同但 ID 不同於父 Session，不會重入正在執行的父對話。
- Runner 冷啟動時會依持久化的 metadata 還原含 `~` 的 child Session，不必依賴 Orchestrator 先建立。

### 2.3 委派權限（capability）

- 只有 Orchestrator 的對話入口會為 direct Session 的該次 Run 簽發委派 capability，並綁定 Session、代理人、runId 與期限。
- 直接呼叫 Runner API、或 delegated Session，都不會取得 capability，因此委派工具不會出現或會被拒絕。
- 管理者設定：`delegation.enabled=false` 或 `a2aEnabled=false` 時不簽發；`allowedTargets` 限制可委派的目標。

### 2.4 工作區邊界

- 工作區依「使用者 ＋ 代理人」區分，同一使用者在同一代理人的不同 Session（含 child）共用工作區。
- 讀寫只限本人工作區與經授權的 `/shared/<使用者>/` 路徑。

## 3. 直接對話

### 3.1 本機代理人

1. 前台以 `POST /sessions` 指定 `agentId` 建立 direct Session。
2. 訊息經 `POST /sessions/:id/messages/stream` 送到 Orchestrator，由它轉送到該代理人的 Runner 並轉播串流。
3. 每個代理人保留自己的對外 port，可個別存取；但只有經 Orchestrator 才會有委派能力。

### 3.2 跨主機代理人

1. 來源主機產生 Session ID，同時在兩邊建立相同 ID 的 direct Session。
2. 遠端代理人在 `agent.json` 設定 `remoteOrchestrator`（必要時 `remoteAgentId` 指定對方名稱）。
3. 訊息、歷史、上傳、工作區、檔案與 Run 狀態全部由來源 Orchestrator 代理到遠端 Orchestrator。
4. 網路中斷時回傳錯誤（例如 `WORKSPACE_UNAVAILABLE`、`STATE_UNAVAILABLE`），前台顯示狀態未知，不做即時同步。

## 4. 委派流程

### 4.1 路由規則

| 優先順序 | 條件 | 送往 |
|---|---|---|
| 1 | 目標設定 `remoteOrchestrator` | 該遠端 Orchestrator（用 `remoteAgentId` 作為對方名稱） |
| 2 | 目標有本機 `endpoint` | 本機 Runner |
| 3 | 兩者皆無 | 依序詢問 `REMOTE_ORCHESTRATORS` 清單，回 404 換下一台，找到後記住該主機 |
| — | 都找不到 | `TARGET_UNAVAILABLE` |

接收端收到轉送請求（`remoteForwarded`）時，只接受本機代理人；目標不在本機回 `TARGET_NOT_LOCAL`，避免主機之間互相轉送形成迴圈。

### 4.2 單一委派步驟

1. 父代理人呼叫 `delegate_agent`，Runner 帶 capability 呼叫本機 Orchestrator。
2. Orchestrator 驗證 capability、目標許可與准入限制（見第 5 節）。
3. 解析並準備附件（第 7 節）。
4. 計算 child Session ID、`runId`、`traceId`，以及期限 `deadlineAt = min(父期限, now + delegationTimeoutMs, now + runTimeoutMs)`。
5. 先在本機 Session 索引寫入 child（mode `delegated`），即使第一次遠端呼叫失敗也能被查到與刪除。
6. 依路由規則送出：本機時先在 Runner 建立 Session，再送 prompt；跨主機時送到對方 `/a2a/call/stream`，由對方完成同樣步驟。
7. 轉播子串流事件，事件帶 `delegatedTo`、`runId`、`childSessionId`、`traceId`，前台顯示在委派視窗。
8. 子代理人以 `delegate_status` 回報結果；收到結束事件才算完成。
9. 若有 artifacts，下載、驗證並存到來源主機（第 7.2 節）。
10. 寫入 Run 結果並回傳父代理人；失敗時附錯誤碼與階段（`errorPhase`）。

### 4.3 `delegate_status`

被委派者每回合必須以 `delegate_status` 結束：

```json
{ "status": "success", "summary": "...", "artifacts": ["reports/result.md"] }
```

```json
{ "status": "needs_confirmation", "summary": "目前進度", "remaining": "需要決定或尚未完成的部分" }
```

- `summary` 必填；`needs_confirmation` 必須填 `remaining`；`artifacts` 最多 8 個。
- 有效的回報會立即結束該次委派 Run；同一回合只採用第一次有效回報。
- 子代理人沒有回報就結束時，視為 `needs_confirmation`（未提供可用交接）。
- `needs_confirmation` 時父代理人向使用者確認，再以同一 child Session 繼續委派。

## 5. 平行委派與准入控制

- `delegate_parallel` 接受 2 到 `maxParallel` 個任務，目標必須互不相同；`maxParallel` 預設 2、上限 8。
- 各分支各自建立 Run 並同時執行，全部結束後彙整每個分支的狀態、摘要、錯誤與產出檔。
- 一個分支失敗不影響其他分支；父 Run 取消時所有分支一起取消。

| 情況 | 回應 |
|---|---|
| 同一父 Session 進行中的委派數超過上限 | 429 `DELEGATION_LIMIT` |
| 同一父 Session 對同一目標已有委派在執行 | 409 `DELEGATION_IN_PROGRESS` |
| 目標 Session 正在執行其他 Run | 409 `SESSION_BUSY`（委派端顯示為 `TARGET_BUSY`） |
| child Session 已封存或刪除中 | `SESSION_CLOSED` |

## 6. 被委派者的工具與 subagent

- delegated Session 不載入 `list_agents`、`delegate_agent`、`delegate_parallel`，也沒有 capability，因此不能再委派。
- 可以使用容器內的 `subagent`，但由包裝層限制：
  - 只能前景執行，深度固定為 1，不可背景、排程、chain 或再嵌套。
  - 次數、時間與取消跟隨父 Run；父 Run 停止時 subagent 一起停止。
  - 子程序使用與父代理人一致的模型設定（鏡像 `models.json`，並以 `pi-child` 身分執行）。
  - 設定 `artifacts:false`，subagent 不自行交付檔案，產出由被委派者統一列入 `delegate_status.artifacts`。

詳見 [SUBAGENT.md](../../SUBAGENT.md)。

## 7. 檔案：附件與產出

### 7.1 附件輸入

- 本回合使用者上傳的檔案自動帶入委派；模型也可指定已知 fileId。
- 每個附件先驗證擁有者與 metadata。
- 本機委派：產生授權過的 `/shared/<使用者>/...` 路徑給被委派者讀取。
- 跨主機委派：先上傳到目標主機的檔案服務（帶 `sessionBound` 綁定 child Session），再把對方路徑交給被委派者。
- 任何附件失敗即以 `ATTACHMENT_FAILED` 結束，不送出委派。
- 直接對話的跨主機上傳經 Session 綁定的 API 轉送到遠端主機。

### 7.2 產出交付（artifacts）

| 規則 | 內容 |
|---|---|
| 數量 | 每次委派最多 8 個 |
| 路徑 | 必須是工作區內的相對檔案路徑，正規化後不可越界、不可為目錄 |
| 大小 | 預設單檔 10 MB（Nginx 上限 11 MB 以容納 multipart 開銷） |
| 完整性 | 下載後計算 SHA-256；跨主機時與遠端提供的雜湊比對 |
| 類型 | 套用第 7.3 節檔案類型政策 |
| 結果 | 存到來源主機，回傳 `fileId`、`containerPath` 與前台檔案卡 |

- 任一產出檔失敗，整個委派以 `ARTIFACT_FAILED` 失敗，不回報部分成功；已成功儲存的檔案不回滾。
- 本機委派會比對執行前後的工作區，對「有修改但未列入 artifacts」的檔案（最多列 20 個，忽略隱藏檔）在結果附上 `[Not delivered]` 清單；工作區超過 5000 個檔案時略過此比對。

### 7.3 檔案類型政策

- MIME 由伺服器依副檔名判斷，不信任用戶端。
- 封鎖執行檔與安裝檔副檔名，並檢查檔頭：Windows PE、ELF、Mach-O 即使改副檔名也拒絕。
- 上傳被拒回 415 `FILE_TYPE_BLOCKED`；產出檔被拒回 `ARTIFACT_FAILED`。
- 下載一律 `Content-Disposition: attachment` 與 `X-Content-Type-Options: nosniff`。

## 8. Run、逾時與取消

### 8.1 Run 欄位

每個 Run 帶 `runId`、`traceId`、`parentRunId`、`deadlineAt`（絕對時間）。同一 Session 重複的 `runId` 回 409，不重播。

### 8.2 完成判定

- 串流必須收到結束事件（`done` 或 `delegation_end`）才算完成。
- 串流中斷回 `STREAM_INCOMPLETE`，期限到回 `TIMEOUT`，連線失敗回 `TARGET_UNAVAILABLE` 或 `REMOTE_ERROR`。

### 8.3 取消與停止

- 前台斷線時 Orchestrator 對 Runner 送出綁定 `runId` 的停止請求；遲到的停止不影響下一個 Run。
- 本機委派在送出後異常結束時，會對子 Runner 送出停止並等待確認；逾 `cancelGraceMs` 未確認時錯誤附註 `STOP_UNCONFIRMED`。
- 只有收到明確停止確認才回報「已停止」。
- steer 與 follow-up 會檢查目前 Run 的 `runId`，不會插進其他 Run。
- 停止後可繼續對話，不自動重送舊操作。

### 8.4 Run 狀態查詢與對帳

- `GET /sessions/:id/runs/:runId` 查詢狀態：`running`、`cancelling`（已要求停止但未確認）、`done`、`error`（附 `errorCode`）。
- 遠端無法回答時回 502 `STATE_UNAVAILABLE`，前台顯示「狀態未知」。
- Orchestrator 重啟後以 Runner 回報為準對帳；Run 結果寫入失敗回 `RUN_STATE_FAILED`。

## 9. 唯一執行政策設定

所有時間設定集中在每台主機的 [`agents/runtime-policy.json`](../../../agents/runtime-policy.json)，Orchestrator 與 Runner 以同一套規則讀取（[Orchestrator](../../../src/utils/execution-policy.ts)、[Runner](../../../container/runner/src/utils/execution-policy.ts)）。

### 9.1 參數

| 參數 | 預設 | 用途 |
|---|---|---|
| `runTimeoutMs` | 1800000（30 分） | 單一 Run 最長時間 |
| `delegationTimeoutMs` | 1740000（29 分） | 單一委派最長時間，略短於 Run 以便父代理人收尾 |
| `connectTimeoutMs` | 45000 | 等待對方回應標頭 |
| `modelIdleTimeoutMs` | 300000 | 模型串流無輸出的上限 |
| `modelRequestTimeoutMs` | 300000 | 單次模型請求上限 |
| `modelMaxRetries` | 3 | 暫時性模型錯誤重試次數 |
| `retryBaseDelayMs` | 2000 | 重試基礎延遲（指數遞增） |
| `compactionTimeoutMs` | 300000 | 壓縮上下文上限 |
| `cancelGraceMs` | 4000 | 等待停止確認 |

### 9.2 分發與快取

- 每個 Run 開始時取得政策快照，執行期間不變。
- 跨主機傳遞時接收端取「本機政策」與「來源政策」較嚴者（只能縮短）。
- Runner 向 Orchestrator 取得政策並快取；暫時連不到時沿用最近一次驗證過的快取，從未取得則拒絕新工作。
- 設定檔錯誤回 503 `POLICY_INVALID`；認證錯誤不沿用快取。
- 手動壓縮與一般 Run 使用同一把鎖，不會同時執行。

## 10. 模型容量

- 有效 context 為「代理人設定值」與「模型伺服器實際載入值」的較小者。
- 送出前估算 token；單則訊息放不下時回 `CONTEXT_EXCEEDED`，不寫入 Session，可繼續對話。
- 模型伺服器回報暫時性容量不足時依 `modelMaxRetries` 重試，前台顯示重試進度。
- 部署要求：`載入的 context ≥ parallel × 單一對話峰值`。每則請求固定約 11K tokens（系統提示與工具定義），建議每個平行槽至少 32768。

背景說明見 [COMPACTION.md](../../COMPACTION.md#多對話並行共用-kv-cache)。

## 11. Session 保留、刪除與清理

### 11.1 刪除

1. 收到刪除請求時，先把整棵樹（父與所有 child，含遠端）標記為刪除中；使用者立即看不到、不能再送訊息。
2. 依序刪除各主機的資料。
3. 全部確認後移除索引並回 200。
4. 有主機無法確認時回 202 `SESSION_DELETE_PENDING`，背景持續重試。
5. 已刪除的 ID 在 10 分鐘內被重新建立會回 409 `SESSION_DELETED`，避免延遲請求復活舊 Session。

### 11.2 建立失敗補償

跨主機建立 direct Session 時，若遠端成功但本機寫入失敗，會刪除遠端的 Session，避免遺留。

### 11.3 閒置清理

- direct Session 與本機 child 不會因閒置被刪除。
- 只有「父 Session 在其他主機」的 child 會被檢查：閒置超過 `SESSION_MAX_AGE_DAYS`（預設 30 天）時，向 `originOrchestrator` 詢問父 Session 是否存在；明確回答不存在才刪除，無法連線或不確定時保留。

### 11.4 檔案

- 使用者上傳的檔案不隨 Session 刪除。
- 平台為委派建立的附件副本與產出檔，在沒有任何 Session 可存取時刪除。

## 12. 前端行為

- child Session 唯讀顯示，從父對話的委派視窗開啟。
- 委派視窗即時顯示子代理人的文字與工具使用（工具名稱、參數、結果摘要）。
- 執行失敗時前台查詢 Run 狀態，依結果顯示（[ChatPage.tsx](../../../../pi-web/src/pages/bot/ChatPage.tsx)）：

| 狀態或錯誤碼 | 前台說法 |
|---|---|
| `running` | 工作仍在執行，可按停止；請勿重送 |
| `cancelling` | 已要求取消但尚未確認停止，Session 保持鎖定 |
| `done` | 已完成，請重新載入歷史避免重複執行 |
| `CANCELLED`、`TIMEOUT` | 工作已停止，可接續，但外部操作不回滾 |
| `INTERRUPTED`、`RUNNER_RESTARTED` | 結果未送達，委派對象可能仍在處理，請先確認結果再決定是否重送 |
| `STOP_UNCONFIRMED`、`STATE_UNAVAILABLE`、`RUN_STATE_FAILED` | 狀態未確認，無法確認已停止，請勿直接重送 |
| 其他錯誤碼 | 執行失敗並已結束 |
| 查詢失敗 | 無法取得狀態，不能確認已停止 |

## 13. 健康檢查

- Orchestrator 與 Runner 的 `/health` 會對儲存目錄（Runner 包含 Session 目錄）實際寫入探測檔，結果快取 5 秒；失敗回 503 `STORAGE_UNAVAILABLE`。

## 14. 錯誤碼一覽

| 錯誤碼 | 階段 | 意義 |
|---|---|---|
| `TIMEOUT` | 傳輸 | 超過期限 |
| `TARGET_UNAVAILABLE` | 路由 | 找不到可連線的目標 |
| `TARGET_NOT_LOCAL` | 路由 | 轉送到的主機沒有該代理人 |
| `REMOTE_ERROR` | 傳輸 | 遠端 Orchestrator 回傳錯誤 |
| `TARGET_BUSY` | 執行 | 目標 Session 忙碌 |
| `TARGET_ERROR` | 執行 | 目標執行失敗 |
| `SESSION_CREATE_FAILED` | 建立 | 無法在目標建立 Session |
| `SESSION_CLOSED` | 建立 | child 已封存或刪除中 |
| `STREAM_INCOMPLETE` | 傳輸 | 串流未收到結束事件 |
| `ATTACHMENT_FAILED` | 檔案 | 附件準備失敗 |
| `ARTIFACT_FAILED` | 檔案 | 產出檔交付失敗 |
| `RUN_STATE_FAILED` | 狀態 | Run 結果無法寫入 |
| `INVALID_SESSION` / `INVALID_RUN` | 驗證 | ID 格式錯誤 |
| `DELEGATION_LIMIT` / `DELEGATION_IN_PROGRESS` | 准入 | 見第 5 節 |
| `CONTEXT_EXCEEDED` | 模型 | 訊息超過上下文 |
| `LLM_UNAVAILABLE` | 模型 | 模型服務無法連線 |
| `POLICY_INVALID` | 設定 | 執行政策錯誤 |
| `STORAGE_UNAVAILABLE` | 健康 | 儲存區不可用 |

## 15. 限制與部署驗收

### 目前限制

- 各主機共用 `A2A_SHARED_SECRET`，沒有每個代理人或主機獨立的身分。
- 多副本 Orchestrator 之間沒有共用鎖，准入限制只在單一程序內有效；沒有目標代理人的全域容量控制。
- 串流不支援斷點續傳；不保證 exactly-once 與外部副作用回復。
- 停止無法保證終止 shell 或第三方外掛產生的所有子程序。
- 只交付 artifacts，不同步整個工作區；同一使用者的平行工作共用工作區，需避免寫同一檔案。
- 被回滾的回合仍留在 JSONL 歷史檔中。

### 部署要求

| 項目 | 要求 |
|---|---|
| 模型伺服器 | `載入的 context ≥ parallel × 單一對話峰值`，見第 10 節 |
| 版本 | 各主機 Orchestrator 與代理人映像版本一致 |
| 時鐘 | 啟用 NTP |
| 密鑰 | 各主機相同 `A2A_SHARED_SECRET`，以部署程序管理 |
| 專用代理人 | 需要額外系統依賴（例如特定格式轉換工具）的代理人，使用各自的映像建置 |

上線前尚待的實機驗收見 [TEST-REPORT.md](TEST-REPORT.md#7-上線前待辦)。

## 16. 自動化驗證

- Orchestrator 單元測試（`npm test`）：child ID、capability、路由、准入、附件與產出、檔案政策、刪除與清理、政策分發。
- Runner 單元測試：委派工具載入規則、subagent 包裝、`delegate_status` 鎖、政策快取、健康檢查。
- 雙主機模擬 E2E（`test/e2e`）：T01–T30，步驟見 [TEST-REPORT.md](TEST-REPORT.md#8-如何重跑測試)。
