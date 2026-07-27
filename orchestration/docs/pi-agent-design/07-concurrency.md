# Ch.07 — 並行工具與中斷契約

教學來源：[ch07-concurrency.md](../claude-code-from-source/book/ch07-concurrency.md)

## 本章判定

**部分符合。** 平台已防止同一 Session 同時處理兩個 Prompt，A2A 與 Scheduler 也有 timeout/abort；但沒有依工具輸入判斷 concurrency safety、順序化結果與 side-effect conflict key 的完整管線。

## 教學原則

- 以每次呼叫的輸入判斷安全性，不只看工具名稱。
- 安全操作可形成 concurrent batch；修改 Context 或共享狀態的操作必須 serial。
- 可在 model stream 尚未結束時推測執行已完整收到的工具。
- 執行可並行，回傳給模型仍維持提交順序。
- Interrupt behavior 必須明確：是否可中斷、何時產生結果、如何清理。
- Context modifier 一律 serial。

## 現有設計

- `promptProcessingLock` 讓同一 Session 的第二個 Prompt 回 `409 SESSION_BUSY`。
- A2A 對 busy 使用有限 backoff retry。
- Prompt、A2A、Scheduler 透過 AbortSignal 與 timeout 中斷。
- 不同 Session、不同 Runner 容器可以並行。
- pi SDK 負責 built-in tool 的實際排程；沒有額外 platform concurrency contract。
- Scheduler 的 Cron 使用 protection，避免相同排程重疊觸發。

配置落點：[`prompt-lock.service.ts`](../../container/runner/src/services/prompt-lock.service.ts)、[`a2a-router.ts`](../../src/orchestrator/a2a-router.ts)、[`task-scheduler.ts`](../../src/scheduler/task-scheduler.ts)。

## 符合項目

- 同 Session 有明確 admission check。
- busy retry 次數與 delay 有上限。
- SSE stream 中斷會清 timer，並嘗試通知下游 abort。
- 跨 Agent 容器故障不必阻塞其他領域 Agent。

## 需補強／缺陷

- Manual compact、delete、restore 未納入相同 lifecycle mutex。
- ToolDefinition 沒有 `isConcurrencySafe(args)` 或 `concurrencyKey(args)` 平台契約。
- 即使兩個 DB/MQ/設備呼叫名稱不同，也可能修改同一資源；目前無 conflict key。
- custom tools 可能在模型一次回傳多個 calls 時被 pi 並行，平台無法保證副作用順序。
- Tool result 對模型的順序保證依賴 SDK，缺相容性測試。
- Abort 後的 shell child process、HTTP mutation 及設備命令是否真正停止未驗證。
- `409` retry 會延長成本；缺 caller-visible retry budget 與 jitter。

## 建議設計

- 每個 Session 使用公平 mutex，涵蓋 prompt/compact/delete/restore。
- 每個工具輸入產生 `concurrencyKey`，例如 `db:table:row`、`device:SN`、`file:canonicalPath`。
- read-only 同 key 可並行；write 同 key serial；physical/destructive 一律 serial。
- 先保守禁止 speculative side effects，只允許可取消、read-only、冪等工具。
- 結果以 tool-call submission index 排序後交回模型。

## 驗收

- 兩個同資源 mutation 永不重疊。
- 不同資源 read-only 可證明並行且不改變結果順序。
- compact 與 prompt/delete 的競態測試通過。
- Abort 後沒有 orphan child process、fetch、timer 或未追蹤設備動作。

