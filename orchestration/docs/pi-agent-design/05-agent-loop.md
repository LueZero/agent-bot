# Ch.05 — Agent Loop、恢復與壓縮

教學來源：[ch05-agent-loop.md](../claude-code-from-source/book/ch05-agent-loop.md)

## 本章判定

**部分符合，且是目前較成熟的核心。** pi `AgentSession` 提供主要 loop；在外層加入 loop guard、final guard、progress、timeout、compaction 與 usage，但 terminal state、資源清理及全部恢復階梯仍未完整型別化。

## 教學原則

- Loop 應有可串流、可取消且具明確終止原因的介面。
- 每個 continue/retry 都要有上限。
- Context 先做輕量裁切，再做重摘要。
- 可恢復錯誤先 withholding，確定失敗後才終止。
- Tool result 與 assistant message 必須維持 protocol 配對。
- Abort、stop hook、fallback、max output 都要有明確 state transition。

## 現有執行方式

1. `createSession()` 建立 pi `AgentSession` 與 `JsonlSessionManager`。
2. `beginPromptRun()` 判斷 design/execution/general task mode。
3. Runner 設定 per-session lock、AbortController 與 attachments。
4. pi loop 串流 model/tool events。
5. extensions 計算 turns、tool calls、重複呼叫、公開進度與 final response。
6. 接近 Context threshold 時由 pi compaction，另提供手動 compact SSE。
7. 完成後回傳 usage/context/paused/error。

配置落點：[`session-manager.ts`](../../container/runner/src/session-manager.ts)、[`runtime-policy.ts`](../../container/runner/src/runtime-policy.ts)、[`prompt.routes.ts`](../../container/runner/src/routes/prompt.routes.ts)。

## 已實作保護

- `maxTurnsPerPrompt`、`maxToolCallsPerPrompt`。
- repeated error、identical call、call pattern 偵測。
- project verification reminder。
- 空 final response 的一次 finalization extension。
- prompt timeout、abort route、A2A abort。
- reserve token、keep recent token、manual/automatic compaction。
- context usage、tool usage 與結構化 SSE 事件。

原 `COMPACTION.md` 的設定與事件責任整併於本章及 [Ch.17](17-performance.md)。

## 需補強／缺陷

- Runner 外層使用事件訂閱而非自己擁有 typed generator terminal result；終止理由分散。
- Manual compact 未使用 prompt 的同一把 lock，可能與 prompt/delete/restore 競態。
- Session delete/eviction 沒有完整 dispose contract。
- 同步 prompt timeout 對進行中的 compaction／background subagent 的取消傳播需測試。
- 工具結果只有部分個別截斷，缺 Layer 0 aggregate result budget。
- 壓縮摘要沒有 provenance、版本與品質回歸測試。
- `isDelegatedPrompt()` 依可偽造字串 marker 判定流程狀態。
- 目前 100 turns／140 tool calls 對昂貴或有副作用工具仍過寬，應按風險／任務類型分級。

## 建議終止型別

`completed | awaiting_approval | paused | aborted_by_user | timeout | max_turns | max_tools | repeated_loop | model_error | tool_error | compaction_failed | policy_denied | deleted`

每一類都必須有：是否可重試、是否保留 Session、是否取消子工作、對使用者訊息及 telemetry code。

## 驗收

- 每個 retry/circuit breaker 都有單元測試與最大成本。
- Prompt/compact/delete/restore 並行測試不會破壞 JSONL。
- Abort 後無殘留 fetch、timer、listener、child process。
- 超大工具結果不會直接灌滿 Context。
- 所有終止路徑都只送出一次 final SSE terminal event。

