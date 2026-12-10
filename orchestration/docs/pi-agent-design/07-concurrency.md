# 並行、逾時與取消

這篇說明哪些工作可以同時進行、哪些會被擋下，以及逾時、取消、斷線時平台回什麼錯誤碼。適合要排查 `SESSION_BUSY`／`DELEGATION_LIMIT` 等錯誤，或設計有副作用工具的人。

## 本篇重點

- **同一個 Session 一次只跑一個 Run**；第二個 prompt 回 `409 SESSION_BUSY`，不排隊、不自動重試。
- **委派的並行**只發生在 `delegate_parallel` 內：一次對 2..`maxParallel` 個不同目標同時執行（預設 2、上限 8）。
- 不同 Session、不同 Agent 容器之間可自由並行；但共用同一台模型伺服器時會互搶 KV cache（見 [模型容量](17-performance.md)）。
- 每個 Run 都有 deadline，取消綁定 `runId`；停止未確認時明確回報 `STOP_UNCONFIRMED`，不假裝已停止。

## 教材對照

[教材第 07 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch07-concurrency.md)：教材強調依操作安全性安排並行、保留結果順序並明訂中斷。本平台主要由 Pi 工具排程、Session 鎖與明確委派批次控制；並行額度不等於共享檔案的協作鎖。

## pi 框架提供什麼

- 模型一次回傳多個工具呼叫時，由 pi 排程執行；工具可宣告 `executionMode: 'sequential'` 強制序列。
- `AbortSignal` 傳入工具 `execute()`。
- `AgentSession.abort()` 中止目前迴圈。

## 本平台怎麼用

### 准入控制（誰會被擋下）

| 情況 | 結果 | 位置 |
|---|---|---|
| 同一 Session 已有 Run 在跑 | `409 SESSION_BUSY` | Runner [`prompt-lock.service.ts`](../../container/runner/src/services/prompt-lock.service.ts) |
| 同一個子 Session 已有委派在跑 | `409 DELEGATION_IN_PROGRESS` | Orchestrator [`delegation-limiter.ts`](../../src/orchestrator/delegation-limiter.ts) |
| 來源 Session 同時委派數超過 `delegation.maxParallel` | `429 DELEGATION_LIMIT` | 同上 |
| `delegate_parallel` 任務數不在 2..`maxParallel`，或目標重複 | 工具直接回錯誤 | Runner [`delegate.ts`](../../container/runner/src/tools/delegate.ts) |
| delegated Session 的 `subagent` 一批超過 `maxParallel` 個 | 工具直接回錯誤 | Runner [`managed-subagent.ts`](../../container/runner/src/tools/managed-subagent.ts) |

- `delegate_agent`、`delegate_parallel`、受控 `subagent` 都宣告為序列工具；模型同一回合呼叫多次時會逐一執行；跨 Agent 平行在 delegate_parallel 批次內執行，同容器 subagent 的平行任務由插件處理。
- 目標回報忙碌時，委派不自動重試，避免重送可能已有副作用的請求。
- 排程的 Cron 有防重疊保護，同一排程不會同時觸發兩次（[`task-scheduler.ts`](../../src/scheduler/task-scheduler.ts)）。

### 逾時與取消

- 所有期限來自 `agents/runtime-policy.json`（見 [模型 API](04-api-layer.md)）。委派期限取 `delegationTimeoutMs`、呼叫者指定值與父 Run 剩餘時間的最小值，並預留取消時間。
- 取消綁定特定 `runId`；遲到的取消不會停到下一個 Run。
- 取消傳到本機附件處理、Session 建立與 prompt 請求。受管遠端 direct 經 Session v1 管理指定 operation，標準 direct 不提供停止控制。取消不刪除附件，也不代表遠端副作用已回滾。
- 已送出 prompt 後取消，等待停止確認的時間為 `cancelGraceMs` 加每一跳 1 秒（預設單跳約 5 秒）。
- Runner 在時限內確認停止回 `200`，未確認回 `202`；刪除 Session 時若 Run 停不下來回 `409 STOP_UNCONFIRMED` 並保留歷史。
- 取消不是外部副作用的回滾保證。

### 錯誤碼

| 錯誤碼 | 意思 |
|---|---|
| `TARGET_UNAVAILABLE` | 找不到或連不上目標 Agent |
| `CONNECT_TIMEOUT` | 在 `connectTimeoutMs` 內無法建立連線或完成控制請求 |
| `STREAM_INCOMPLETE` | SSE 結束但沒收到終止事件，或最後一個事件不完整 |
| `TIMEOUT` | 超過 Run 或委派的 deadline |
| `CANCELLED` | 使用者或上層取消 |
| `INTERRUPTED` | 程序重啟等原因中斷，事後對帳無法確認結果 |
| `STOP_UNCONFIRMED` | 已要求停止，但在時限內沒確認停下 |

對話操作見 [對話管理](../ARCHITECTURE.md#對話管理)，遠端操作契約見 [A2A.md](../A2A.md)。

## 後續改善與驗收

- 不同 Session／Agent 寫同一使用者同一路徑的協調尚未統一，需定義輸出命名、衝突與原子提交。
- 後續若依工具參數動態判定可並行，先驗收有副作用操作的順序，以及取消不誤停下一個 Run。

## 相關文件

- [模型 API](04-api-layer.md)：逾時政策
- [子代理人](08-sub-agents.md)：委派與 subagent 的並行上限
- [效能與容量](17-performance.md)：模型伺服器的並行容量
