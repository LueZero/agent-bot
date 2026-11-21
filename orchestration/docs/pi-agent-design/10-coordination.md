# Ch.10 — 多 Agent 協作與排程

這篇說明多個 Agent 如何分工：協調者怎麼挑選目標、委派的完整流程、平行委派的規則，以及排程工作怎麼執行。適合要設計多 Agent 工作流程或排查「委派後結果不如預期」的人。

對照教材：*claude-code-from-source* Ch.10 Coordination。

## 本篇重點

- **判定：部分符合。**
- 委派是**前景、同步等待結果**的互動：父 Run 會等子工作結束；沒有「送出後不管」的假非同步。
- 協作只有一層：direct Session 委派給其他 Agent，被委派者不能再往下委派（見 [Ch.08](08-sub-agents.md)）。
- 背景工作有兩種：排程（`TaskScheduler`）與 direct Session 明確要求的背景 subagent，各有自己的生命週期。
- 仍缺：一般化的訊息佇列（mailbox）、跨節點身分、多副本排程鎖與背壓。

## 設計原則（教材）

- 任務要有明確的類型、狀態與狀態機。
- 前景用事件串流；背景用結果、進度、通知等多通道。
- 協調者只持有協調工具，不直接做 worker 的工作。
- 團隊成員有名稱、訊息佇列、權限轉送與停止開關。
- 共享的登錄表與佇列必須有上限。
- 選擇同步、非同步、fork、群體協作時要計入成本。

## pi 框架提供什麼

- 單一 `AgentSession` 的迴圈與事件；`pi-subagents` 的同容器子代理人（含背景執行）。
- pi 沒有跨 Agent 委派、排程或多 Agent 狀態機；這些都是平台功能。

## 本平台怎麼用

### 委派流程

1. 使用者在 direct Session 提出需求。範例協調者 `main` 依 `AGENTS.md` 的規則，先用 `list_agents` 取得目前可用的 Agent（不沿用舊清單、不猜 ID）。
2. 呼叫 `delegate_agent`（單一目標），或在任務可拆成彼此獨立、分屬不同 Agent 時呼叫 `delegate_parallel`。
3. Orchestrator 檢查委派憑證與准入（`409 DELEGATION_IN_PROGRESS`、`429 DELEGATION_LIMIT`），建立或沿用子 Session，並把當回合附件帶過去。
4. 本機目標由 Orchestrator 直連 Runner；跨主機目標經對方 Orchestrator 轉送。
5. 子 Session 以 delegated 模式執行，進度、工具事件以 SSE 回傳給父層。
6. 子 Agent 以 `delegate_status` 交接結果；列入 `artifacts` 的檔案經驗證後存回來源。
7. 父 Agent 整理結果回覆使用者。

### 平行委派的規則

- `delegate_parallel` 一次 2..`maxParallel` 個任務，每個任務的目標 Agent 必須不同。
- 等待全部結果後一起回傳；部分失敗時逐一說明哪些成功、哪些失敗。
- 只適合互相獨立的任務；有先後依賴的工作應分次使用 `delegate_agent`。
- 沒有跨 Agent 的相依圖（DAG）、相依失敗處理或兄弟任務之間的取消傳遞。

### 結果保存

- 委派的 Run 紀錄存在磁碟；`A2ARouter` 另有 5 分鐘的記憶體結果快取。
- 重啟後改用 Session 的 Run API 查詢，不能假設記憶體快取還在。
- `waitForResult: false` 不支援。

### 排程工作

- 有資料庫設定時啟用：`PgTaskStore` 保存一次性與 Cron 排程及每次執行紀錄。
- 每次執行建立新的 Session 並直接呼叫 Runner（帶共用服務密鑰）。
- 執行狀態：`queued` → `running` → `done`／`failed`／`timeout`／`aborted`。失敗依 `maxRetry` 以指數退避重試（5 秒起、最多 30 秒）。
- Cron 有防重疊保護。

程式位置：[`a2a-router.ts`](../../src/orchestrator/a2a-router.ts)、[`delegate.ts`](../../container/runner/src/tools/delegate.ts)、[`task-store.ts`](../../src/scheduler/task-store.ts)、[`task-scheduler.ts`](../../src/scheduler/task-scheduler.ts)。

### WebSocket

- `/api/ws` 目前只用來維持連線狀態（連線確認與 ping／pong），依使用者限制連線數；不承載委派結果或排程通知。

## 限制與待補

- 範例協調者沒有工具層的硬限制，仍可自己做 worker 的工作。
- 委派憑證綁定使用者、來源 Session、Agent 與期限；但跨 Orchestrator 信任仍是共用密鑰，沒有 nonce 或防重放。
- Runner 環境變數中有共用密鑰；讀得到它的 shell 可能繞過委派憑證，工具限制不能取代完整授權。
- 沒有一般化的訊息佇列、有界佇列、無法投遞處理（dead-letter）與送達確認。
- `TaskScheduler` 使用程序內計時器；多副本可能重複排程，缺分散式租約。
- 排程直接呼叫 Runner；之後改為 Agent 範圍的認證時要一起調整。
- 目標 Session 忙碌時不排隊，也不回報排隊位置。
- `maxParallel` 計數只在單一程序內；目標 Agent 沒有全域並行上限。

## 建議方向與驗收

建議的協作狀態：

`created → queued → running → awaiting_approval | succeeded | failed | timed_out | cancelled`

每個任務保存：呼叫者、擁有者、Agent、Session、trace、父任務、嘗試次數、期限、冪等鍵、結果參照。跨 Agent 工作流程以 DAG 邊表示，不靠 Prompt 隱含順序。

驗收：

- 多個 Orchestrator 副本時，排程只執行一次。
- 每個背景結果在重啟後仍可查詢。
- 取消從父層傳到所有子工作，最終狀態可稽核。
- 協調者無法直接執行 worker 工具。
- 佇列滿時明確拒絕或排隊，不以無限重試壓垮下游。

## 相關文件

- [Ch.07 並行](07-concurrency.md)：准入控制與錯誤碼
- [Ch.08 子代理人](08-sub-agents.md)：誰能委派、檔案交付
- [Ch.16 遠端與跨主機](16-remote.md)：跨主機委派
- [AGENT.md](../AGENT.md)：委派交接與多主機部署
