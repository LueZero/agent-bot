# Ch.03 — 狀態與所有權

教學來源：[ch03-state.md](../claude-code-from-source/book/ch03-state.md)

## 本章判定

**部分符合。** 已分開 Session、Task、Insight、Registry 與 Runner runtime state，也有 JSONL／JSON／PostgreSQL 持久化；但狀態所有權、上限、交易邊界與熱更新一致性仍不足。

## 教學原則

- 依存取模式區分 bootstrap singleton 與 reactive state。
- Sticky latch 避免 Session 中途改變 Prompt Cache key。
- 副作用集中在 state diff，不散落於每個 mutation site。
- 診斷型狀態可在 process exit 持久化；交易型狀態不可依賴 exit。
- 重複狀態需要單一同步點。

## 現有狀態模型

| 狀態 | 所有者 | 儲存 |
|---|---|---|
| Session metadata | Orchestrator `SessionStore` | `data/sessions/sessions.json` + Map |
| 對話與 pi history | Runner `JsonlSessionManager` | 每 Session JSONL |
| Active AgentSession | Runner | `_sessions` Map |
| Prompt lock/abort | Runner | Set/Map |
| A2A result | Orchestrator `A2ARouter` | TTL Map |
| Agent registry | Orchestrator | Map + agent files reload |
| Scheduled task/run | `PgTaskStore` | PostgreSQL |
| UI connection | Orchestrator | WebSocket connection Map |

配置落點：[`src/session/session-store.ts`](../../src/session/session-store.ts)、[`container/runner/src/session-manager.ts`](../../container/runner/src/session-manager.ts)、[`src/scheduler/task-store.ts`](../../src/scheduler/task-store.ts)。

## 符合項目

- 交易性排程資料使用 PostgreSQL，不依賴 process exit。
- 對話狀態以可檢查的 JSONL 保存。
- A2A result 有 TTL 清除。
- Session 使用獨立 pi AgentSession，不共用 message history。

## 需補強／缺陷

- Runner `_sessions` Map 沒有 TTL、LRU、容量上限與 dispose。
- Session metadata 同時存在 Orchestrator 與 Runner meta file，缺 revision/ownership reconciliation。
- Session 建立時載入新 `agentConfig`，Prompt Router 卻保留 startup config，報表與實際模型可能不同。
- Prompt lock、aborter、attachments、delegation gates 分散在多個 Map，清理不具交易性。
- `sessions.json` 全檔寫入在多 process／崩潰情境缺原子更新與 lock。
- Prompt Cache sticky latches 未實作；設定熱更新可能改變穩定 prefix。
- 沒有 state schema version 與 migration。
- UI 不在本 repo，沒有 reactive state contract；目前只能評估 transport state。

## 建議狀態不變條件

- `SessionRecord` 是 user/agent/session ownership 的唯一來源。
- Runner Session 保存 `configHash`、`policyHash`、`createdAt`、`lastUsedAt`。
- 所有 Session runtime resources 由單一 `SessionRuntime` 物件持有並一次 dispose。
- `prompt/compact/delete/restore` 透過同一 lifecycle mutex。
- Map 都有容量、TTL、eviction metric。
- metadata 寫入採 atomic replace 或資料庫交易。

## 驗收

- 崩潰重啟後 Session ownership、JSONL 與 metadata 可一致還原。
- 熱更新不改變既有 Session 的 provider/policy 計算。
- Eviction 會解除 listener、abort job、關閉資源且不刪除持久歷史。
- 併發建立／刪除同一 Session 不產生 orphan state。
