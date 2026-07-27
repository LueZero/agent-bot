# Ch.10 — Task、Coordinator 與多 Agent 協作

教學來源：[ch10-coordination.md](../claude-code-from-source/book/ch10-coordination.md)

## 本章判定

**部分符合。** 平台已有 coordinator profile、A2A sync/stream、background result、Task Scheduler 與 WebSocket 通知；但 task state、mailbox、身分、背壓與 coordinator tool restriction 尚未完整。

## 教學原則

- Task 使用明確 type/status/state machine。
- Foreground 用 generator/event chain；background 用結果、進度、通知多通道。
- Coordinator 只持有協調工具，不直接做 worker 工作。
- Team member 有名稱、mailbox、permission forwarding 與 kill switch。
- 結構化 protocol 支援 send、broadcast、shutdown、approval。
- Shared registry/mailbox 必須有界。
- 選擇 sync、async、fork、swarm 時要計入成本。

## 現有設計

- Coordinator routing Skill 可根據 capability registry 選擇目標 Agent。
- `delegate_agent` 透過 A2A Router 建立／沿用 target Session。
- SSE 轉送 target progress/tool/final，並以 `delegate_status` 完成 handoff。
- `A2ARouter.results` 保存 async 結果並設 TTL。
- `PgTaskStore` 保存 one-shot/cron task 與 run。
- `TaskScheduler` 有 queued/running/succeeded/failed/timeout/retry/cancel 流程。
- WebSocket 依 user/session/agent key 維護通知連線。

配置落點：[`task-store.ts`](../../src/scheduler/task-store.ts)、[`task-scheduler.ts`](../../src/scheduler/task-scheduler.ts)、[`a2a-router.ts`](../../src/orchestrator/a2a-router.ts)。

## 符合項目

- Foreground 與 background 皆有通道。
- Retry、timeout、abort 與 result TTL 有上限。
- Task run 持久化於 PostgreSQL。
- Agent registry 支援 local/remote endpoint。
- delegate handoff 有結構化狀態，而非只解析自然語言。

## 需補強／缺陷

- Reference coordinator profile 沒有工具硬限制。
- A2A 使用 shared secret，缺 per-agent identity、audience、nonce/replay。
- 沒有一般化 mailbox、bounded queue、dead-letter、delivery acknowledgement。
- `A2ARouter.results` 為 process-local，重啟會失去 background result。
- TaskScheduler 使用 process timer/Cron；多副本可能重複排程，缺 distributed lease。
- Scheduler 直接呼叫 Runner endpoint，若補上服務 auth 需同步設計。
- Session busy retry 沒有 queue position/backpressure；大量委派可能形成 retry storm。
- 沒有跨 Agent DAG、dependency failure/partial success/cancel propagation。

## 建議協作狀態

`created → queued → running → awaiting_approval | succeeded | failed | timed_out | cancelled`

每個 task 必須保存 caller、owner、agent、session、trace、parentTask、attempt、deadline、idempotency key、result reference。跨 Agent workflow 另以 DAG edge 表示，不以 Prompt 隱含順序。

## 驗收

- 多 Orchestrator 副本只執行一次排程。
- 每個 background result 可在重啟後查詢。
- Cancel 從 parent 傳播至所有 child，且最後狀態可稽核。
- Coordinator 無法直接執行 worker 工具。
- Queue 滿時明確拒絕或排隊，不以無限 retry 施壓下游。
