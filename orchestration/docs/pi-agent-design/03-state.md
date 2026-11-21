# Ch.03 — 狀態與所有權

這篇列出平台有哪些狀態、各由誰擁有、存在哪裡，以及 Session 的建立、刪除與保留規則。適合要修改 Session 流程、排查資料不一致或規劃備份的人。

對照教材：*claude-code-from-source* Ch.03 State。

## 本篇重點

- **判定：部分符合。** Session、Run、排程、Agent 登錄表與 Runner 執行狀態已分開保存，重要資料都落地到 JSONL、JSON 或 PostgreSQL。
- Session 索引與 Run 紀錄採「寫暫存檔再改名」的原子更新。
- 刪除父 Session 會連同整棵子樹（含跨主機）一起刪除；Session 不會因閒置自動過期。
- 仍缺：Runner 記憶體中 Session 的容量上限與回收、Orchestrator 與 Runner 之間的 metadata 對帳。

## 設計原則（教材）

- 依存取模式區分啟動期單例與會變動的狀態。
- 用「黏性鎖定」（sticky latch）避免 Session 中途改變 Prompt Cache 的鍵。
- 副作用集中在狀態差異處理，不散落在各個修改點。
- 交易型狀態不可依賴程序結束時才寫入。
- 重複的狀態需要單一同步點。

## pi 框架提供什麼

- `JsonlSessionManager`：每個 Session 一個 JSONL 檔，保存完整對話與分支。
- `AgentSession` 物件：持有執行中的模型、工具與事件訂閱。
- pi 不提供多使用者擁有權、刪除串聯或跨程序狀態，這些由平台處理。

## 本平台怎麼用

### 狀態一覽

| 狀態 | 擁有者 | 儲存位置 |
|---|---|---|
| Session 索引（使用者、Agent、父子關係、用量） | Orchestrator `SessionStore` | `data/sessions/sessions.json` ＋ 記憶體 Map |
| Run 紀錄（每次 prompt／委派） | Orchestrator | `data/sessions/runs/<sessionId>/<runId>.json` |
| 對話歷史 | Runner `JsonlSessionManager` | 每個 Session 一個 JSONL |
| 執行中的 `AgentSession` | Runner | 記憶體 `_sessions` Map |
| Prompt 鎖與取消控制 | Runner | 記憶體 Set／Map |
| 委派結果快取 | Orchestrator `A2ARouter` | 記憶體，5 分鐘後清除 |
| Agent 登錄表 | Orchestrator | 記憶體，`agent.json` 變更時重載 |
| 排程工作與執行紀錄 | `PgTaskStore` | PostgreSQL |
| WebSocket 連線 | Orchestrator | 記憶體，依使用者（或 IP）計數 |

程式位置：[`src/session/session-store.ts`](../../src/session/session-store.ts)、[`container/runner/src/session-manager.ts`](../../container/runner/src/session-manager.ts)、[`src/scheduler/task-store.ts`](../../src/scheduler/task-store.ts)。

### Run 的持久化

- 每次 prompt 或委派都有一個 `runId`，並帶 deadline。
- Run 狀態寫到磁碟；Orchestrator 重啟後會對帳仍標示「執行中」的 Run，無法確認者以 `INTERRUPTED` 結束。
- 委派結果的記憶體快取只是加速用；重啟後改由 Session 的 Run API 查詢。

### 刪除規則

- 刪除父 Session 時，連同所有子 Session（包含其他主機上的）一起刪除。
- 流程：先把整棵樹標記為 `deleting` → 逐一請各 Runner／遠端 Orchestrator 刪除 → 全部確認後才移除紀錄。
- 有任何一處未確認時回 `202 SESSION_DELETE_PENDING`，由背景定期重試。
- Runner 刪除時若執行中的 Run 在 `cancelGraceMs` 內沒停下，回 `409 STOP_UNCONFIRMED` 並保留歷史，讓上層重試。

### 保留規則

- Session 不會因閒置自動過期。
- 唯一例外：父 Session 在其他主機的委派子 Session，閒置超過 `SESSION_MAX_AGE_DAYS`（預設 30 天），**且**來源主機明確回答父 Session 已不存在（或正在刪除）時，才會被清除。來源主機無法連線或沒有回答時一律保留。

## 限制與待補

- Runner 的 `_sessions` Map 沒有 TTL、LRU 或容量上限，只有刪除時才釋放。
- Session metadata 同時存在 Orchestrator 索引與 Runner 的 meta 檔，缺少版本號與對帳。
- Prompt 鎖、取消控制、附件等分散在多個 Map，清理不是單一交易。
- 沒有 Prompt Cache 的黏性鎖定；設定熱更新可能改變穩定前綴。
- 沒有狀態 schema 版本與遷移機制。
- 單一 Orchestrator 程序內的計數（例如委派並行數）不跨副本共享。

## 建議方向與驗收

建議：

- `SessionRecord` 是使用者／Agent／Session 擁有權的唯一來源。
- Runner Session 保存 `configHash`、`policyHash`、`createdAt`、`lastUsedAt`。
- 所有 Session 執行資源集中在單一 `SessionRuntime` 物件，一次釋放。
- prompt、compact、delete、restore 共用同一個生命週期鎖。
- 所有 Map 都有容量、TTL 與淘汰指標。

驗收：

- 崩潰重啟後，Session 擁有權、JSONL 與 metadata 能一致還原。
- 熱更新不改變既有 Session 的模型與政策。
- 淘汰 Session 會解除監聽、取消工作、關閉資源，但不刪除持久歷史。
- 同時建立與刪除同一 Session 不會留下孤兒狀態。

## 相關文件

- [Ch.05 Agent Loop](05-agent-loop.md)：Run 的終止與回捲
- [Ch.07 並行](07-concurrency.md)：Session 鎖與取消
- [Ch.16 遠端與跨主機](16-remote.md)：跨主機刪除與 Session 代理
