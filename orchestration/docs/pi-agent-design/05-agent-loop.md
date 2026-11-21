# Ch.05 — Agent Loop、終止與壓縮

這篇說明一次 prompt 在 Runner 內怎麼跑完：迴圈防護、逾時、取消、壓縮，以及失敗時怎麼保護 Session 不被損壞。適合要調整執行上限、排查「Agent 停住或無限迴圈」的人。

對照教材：*claude-code-from-source* Ch.05 Agent Loop。

## 本篇重點

- **判定：部分符合，是目前最成熟的核心。** pi `AgentSession` 提供主迴圈；平台在外層加了迴圈防護、最終回覆保護、進度、期限、取消、壓縮與用量回報。
- 每次 prompt 是一個 Run，有 `runId` 與 deadline；SSE 必須收到終止事件（`done` 或 `error`）才算完成。
- 失敗的回合會回捲，避免一則放不下的訊息讓整個 Session 之後都無法使用。
- 仍缺：型別化的終止原因、完整的資源釋放契約、工具結果的累積預算。

## 設計原則（教材）

- 迴圈可串流、可取消，且有明確的終止原因。
- 每一種「繼續／重試」都要有上限。
- Context 先輕量裁切，再做重量級摘要。
- 可恢復的錯誤先暫緩，確定失敗才終止。
- 工具結果與 assistant 訊息必須成對。

## pi 框架提供什麼

- `AgentSession.prompt()`：模型 ↔ 工具迴圈、事件串流。
- 自動壓縮：接近 context 上限時摘要舊訊息（`reserveTokens`、`keepRecentTokens`）。
- 手動壓縮 API、`abort()`、steer／follow-up。
- Extension 事件：turn、tool、message、compaction，可用來插入防護邏輯。

## 本平台怎麼用

### 執行流程

1. `createSession()` 建立 `AgentSession` 與 `JsonlSessionManager`。
2. `beginPromptRun()` 判斷任務類型（執行、分析、設計），決定輸出與取樣設定。
3. Runner 取得 Session 鎖、建立取消控制、帶入附件。
4. pi 迴圈串流模型與工具事件。
5. Extensions 計算回合數、工具呼叫數、重複呼叫，輸出公開進度與最終回覆。
6. 接近 context 上限時由 pi 自動壓縮；另提供手動壓縮 SSE。
7. 結束時回傳用量、context 使用量、是否暫停或錯誤。

程式位置：[`session-manager.ts`](../../container/runner/src/session-manager.ts)、[`runtime-policy.ts`](../../container/runner/src/runtime-policy.ts)、[`prompt.routes.ts`](../../container/runner/src/routes/prompt.routes.ts)。

### 已實作的防護

| 防護 | 說明 |
|---|---|
| 回合與工具上限 | `maxTurnsPerPrompt` 100、`maxToolCallsPerPrompt` 140 |
| 迴圈偵測 | 重複錯誤、相同呼叫、呼叫模式循環；先擋下並提示換方法，持續無效才暫停 |
| 驗證提醒 | 需要查證專案的問題，第一回合沒用工具時補提醒一次 |
| 空回覆保護 | 最終回覆為空時，再要求模型補一次 |
| 期限與閒置監控 | 依 `agents/runtime-policy.json`（見 [Ch.04](04-api-layer.md)） |
| 取消 | 綁定特定 `runId`，不會誤停下一個 Run |
| 壓縮 | 自動與手動共用同一個 Session 鎖與期限 |
| 單則訊息過大 | 送出前估算；放不下時回 `CONTEXT_EXCEEDED`，不寫入歷史 |
| 失敗回合回捲 | 模型仍回報 context 溢位時，把該回合從有效分支移除 |

### 暫停與接續

- 觸發政策上限時以 `done.paused=true` 結束，並附 `continuation`；歷史、工具結果與工作區修改都保留。
- 使用者確認後在同一 Session 繼續，取得新的回合與工具額度。
- 委派中的 Agent 暫停時，會以 `needs_confirmation` 回報給上層。

### 取消的保證

- 取消後在 `cancelGraceMs` 內確認停止才算停止；未確認時回 `STOP_UNCONFIRMED`，Run 保持取消中並持有鎖，直到 SDK 真正返回才清理。
- 不會用「連線斷了」假裝已停止。
- 明確要求背景執行的 subagent 有獨立生命週期，不在前景停止的保證範圍內（見 [Ch.08](08-sub-agents.md)）。

## 限制與待補

- Runner 用事件訂閱觀察迴圈，沒有自己擁有的型別化終止結果；終止原因分散。
- Session 刪除或淘汰沒有完整的資源釋放契約。
- 真實模型、多主機與完整子程序樹的取消清理仍需部署驗收。
- 工具結果只有個別截斷，沒有整體預算。
- 壓縮摘要沒有來源、版本與品質回歸測試。
- 100 回合／140 次工具呼叫對昂貴或有副作用的工具偏寬，應依風險與任務類型分級。

## 建議方向與驗收

建議的終止型別：

`completed | awaiting_approval | paused | aborted_by_user | timeout | max_turns | max_tools | repeated_loop | model_error | tool_error | compaction_failed | policy_denied | deleted`

每一種都要定義：可否重試、是否保留 Session、是否取消子工作、使用者看到的訊息與遙測代碼。

驗收：

- 每個重試與斷路器都有單元測試與最大成本。
- prompt、compact、delete、restore 並行時不會破壞 JSONL。
- 取消後沒有殘留的 fetch、計時器、監聽或子程序。
- 超大工具結果不會直接塞滿 context。
- 每條終止路徑都只送出一次最終 SSE 事件。

## 相關文件

- [Ch.04 模型 API](04-api-layer.md)：逾時政策
- [Ch.07 並行](07-concurrency.md)：Session 鎖與取消
- [Ch.17 效能與容量](17-performance.md)：context 與壓縮
- [AGENT.md](../AGENT.md)：執行政策設定
- [COMPACTION.md](../COMPACTION.md)：壓縮門檻、有效 context 與單則訊息上限
