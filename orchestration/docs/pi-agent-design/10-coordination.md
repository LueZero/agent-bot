# 多 Agent 協作與排程

這篇說明多個 Agent 如何分工：協調者怎麼挑選目標、委派的完整流程、平行委派的規則，以及排程工作怎麼執行。適合要設計多 Agent 工作流程或排查「委派後結果不如預期」的人。

## 本篇重點

- 委派是**前景、同步等待結果**的互動：父 Run 會等子工作結束；沒有「送出後不管」的假非同步。
- 平台受控委派只有一層：direct Session 派給 delegated Session，後者不能再次委派。平台無法限制獨立服務的內部執行方式（見 [子代理人與委派](08-sub-agents.md)）。
- 背景工作有兩種：排程（`TaskScheduler`）與 direct Session 明確要求的背景 subagent，各有自己的生命週期。

## 教材對照

[教材第 10 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch10-coordination.md)：教材區分任務狀態、交接通道、背景工作及團隊協作。本平台實作前景委派、結構化 delegate_status 與排程；A2A Task 和排程 Task 是各自的資料模型，尚無通用 swarm 或持久 Agent mailbox。

## pi 框架提供什麼

- 單一 `AgentSession` 的迴圈與事件；`pi-subagents` 的同容器子代理人（含背景執行）。
- pi 沒有跨 Agent 委派、排程或多 Agent 狀態機；這些都是平台功能。

## 本平台怎麼用

### 委派流程

1. 使用者在 direct Session 提出需求。啟用委派的代理人先用 `list_agents` 取得已登錄且允許委派的目標，再依描述選擇；查詢結果不代表服務健康。
2. 呼叫 `delegate_agent`（單一目標），或在任務可拆成彼此獨立、分屬不同 Agent 時呼叫 `delegate_parallel`。
3. Orchestrator 檢查委派憑證與准入（`409 DELEGATION_IN_PROGRESS`、`429 DELEGATION_LIMIT`），建立或沿用子 Session；合併本輪附件與 filePaths，相同儲存域的本機／跨主機目標皆使用授權參照。
4. Orchestrator A2A Client 取得目標 Agent Card（本機為 `{endpoint}/.well-known/agent-card.json`，跨主機為 Catalog 的 `a2a.cardUrl`），以 A2A SDK 直接呼叫 Card 宣告的 A2A Server。
5. 受管目標以 delegated 模式執行（A2A `contextId` 即子 Session ID），進度與工具事件轉為 SSE 回傳。獨立目標收到標準 Message，依 Card 宣告的格式接收附件。
6. 同域受管目標以 `delegate_status` 回報共用檔案相對路徑，來源驗證後交付；獨立目標可用回覆的 `Message.parts` 或 `Task.artifacts[].parts` 回傳檔案，由來源驗證後匯入。
7. 父 Agent 整理結果回覆使用者。

### 平行委派的規則

- `delegate_parallel` 一次 2..`maxParallel` 個任務，每個任務的目標 Agent 必須不同。
- 等待全部結果後一起回傳；部分失敗時逐一說明哪些成功、哪些失敗。
- 只適合互相獨立的任務；有先後依賴的工作應分次使用 `delegate_agent`。

### 結果保存

- 委派的 Run 紀錄存在磁碟；Orchestrator `A2AClient` 另有 5 分鐘的記憶體結果快取。
- 重啟後改用 Session 的 Run API 查詢，不能假設記憶體快取還在。

### 排程工作

- 有資料庫設定時啟用：`PgTaskStore` 保存一次性與 Cron 排程及每次執行紀錄。
- 每次執行建立新的 Session 並直接呼叫 Runner（帶共用服務密鑰）。
- 執行狀態：`queued` → `running` → `done`／`failed`／`timeout`／`aborted`。失敗依 `maxRetry` 以指數退避重試（5 秒起、最多 30 秒）。
- Cron 有防重疊保護。

程式位置：[`client.ts`](../../src/a2a/client.ts)、[`delegate.ts`](../../container/runner/src/tools/delegate.ts)、[`task-store.ts`](../../src/scheduler/task-store.ts)、[`task-scheduler.ts`](../../src/scheduler/task-scheduler.ts)。

## 後續改善與驗收

- 如需背景 A2A 工作或 peer 訊息，先定義任務、交接、重播、過期與父子刪除契約。
- 驗收部分失敗、重啟後結果可查、訊息不重複，以及任務完成後不遺留無主執行資料。

## 相關文件

- [並行](07-concurrency.md)：准入控制與錯誤碼
- [子代理人](08-sub-agents.md)：誰能委派、檔案交付
- [遠端與跨主機](16-remote.md)：跨主機委派
- [AGENT.md](../AGENT.md)：委派交接與多主機部署
