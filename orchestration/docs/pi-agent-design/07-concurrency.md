# Ch.07 — 並行、逾時與取消

這篇說明哪些工作可以同時進行、哪些會被擋下，以及逾時、取消、斷線時平台回什麼錯誤碼。適合要排查 `SESSION_BUSY`／`DELEGATION_LIMIT` 等錯誤，或設計有副作用工具的人。

對照教材：*claude-code-from-source* Ch.07 Concurrency。

## 本篇重點

- **判定：部分符合。**
- **同一個 Session 一次只跑一個 Run**；第二個 prompt 回 `409 SESSION_BUSY`，不排隊、不自動重試。
- **委派的並行**只發生在 `delegate_parallel` 內：一次對 2..`maxParallel` 個不同目標同時執行（預設 2、上限 8）。
- 不同 Session、不同 Agent 容器之間可自由並行；但共用同一台模型伺服器時會互搶 KV cache（見 [Ch.17](17-performance.md)）。
- 每個 Run 都有 deadline，取消綁定 `runId`；停止未確認時明確回報 `STOP_UNCONFIRMED`，不假裝已停止。
- 仍缺：依工具參數判斷能否並行、副作用衝突鍵、Session 完整生命週期鎖。

## 設計原則（教材）

- 依每次呼叫的參數判斷是否安全，而不只看工具名稱。
- 安全的操作可一起並行；會修改 context 或共享狀態的操作必須序列執行。
- 執行可以並行，但回給模型的結果要維持原本順序。
- 中斷行為要明確：可否中斷、何時產生結果、如何清理。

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

- `delegate_agent`、`delegate_parallel`、受控 `subagent` 都宣告為序列工具；模型同一回合呼叫多次時會逐一執行，並行只發生在 `delegate_parallel` 內部。
- 目標回報忙碌時，委派不自動重試，避免重送可能已有副作用的請求。
- 排程的 Cron 有防重疊保護，同一排程不會同時觸發兩次（[`task-scheduler.ts`](../../src/scheduler/task-scheduler.ts)）。

### 逾時與取消

- 所有期限來自 `agents/runtime-policy.json`（見 [Ch.04](04-api-layer.md)）。委派期限取 `delegationTimeoutMs`、呼叫者指定值與父 Run 剩餘時間的最小值，並預留取消時間。
- 取消綁定特定 `runId`；遲到的取消不會停到下一個 Run。
- 取消會一路傳到附件上傳、Session 建立與 prompt 請求，跨主機轉送也一樣。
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

詳細契約見 [需求 00001 設計規格](../requirements/00001/DESIGN-SPEC.md)。

## 限制與待補

- prompt、手動壓縮、restore、delete 還沒有共用同一個完整的生命週期鎖（delete 會等目前 Run 結束）。
- 工具沒有 `isConcurrencySafe(args)` 或 `concurrencyKey(args)` 平台契約。
- 名稱不同的兩個資料庫／設備工具可能改到同一資源，目前沒有衝突鍵。
- 自訂工具若沒宣告序列，模型一次回傳多個呼叫時可能被並行執行，副作用順序無保證。
- 取消後 shell 子程序、HTTP 寫入與設備指令是否真的停止，尚未驗證。
- 忙碌的 Session 沒有排隊或背壓；相同 `runId` 不會重播，但新的 Run 仍可能重複外部副作用，需由領域層做冪等。
- `maxParallel` 計數只存在單一 Orchestrator 程序內；沒有每個目標 Agent 的全域並行上限。

## 建議方向與驗收

建議：

- 每個 Session 使用公平鎖，涵蓋 prompt／compact／delete／restore。
- 每次工具呼叫產生 `concurrencyKey`，例如 `db:table:row`、`device:SN`、`file:canonicalPath`。
- 同鍵唯讀可並行，同鍵寫入序列化；實體控制與破壞性操作一律序列。
- 推測式執行只允許可取消、唯讀、冪等的工具。

驗收：

- 兩個改同一資源的寫入永遠不會重疊。
- 不同資源的唯讀呼叫可並行，且回給模型的順序不變。
- compact 與 prompt／delete 的競態測試通過。
- 取消後沒有孤兒子程序、fetch、計時器或未追蹤的設備動作。

## 相關文件

- [Ch.04 模型 API](04-api-layer.md)：逾時政策
- [Ch.08 子代理人](08-sub-agents.md)：委派與 subagent 的並行上限
- [Ch.17 效能與容量](17-performance.md)：模型伺服器的並行容量
