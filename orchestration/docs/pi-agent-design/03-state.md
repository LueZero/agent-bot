# 狀態與所有權

這篇列出平台有哪些狀態、各由誰擁有、存在哪裡，以及 Session 的建立、刪除與保留規則。適合要修改 Session 流程、排查資料不一致或規劃備份的人。

## 本篇重點

- Session、Run、排程、Agent 登錄表與 Runner 執行狀態已分開保存，重要資料都落地到 JSONL、JSON 或 PostgreSQL。
- Session 索引與 Run 紀錄採「寫暫存檔再改名」的原子更新。
- 刪除父 Session 會處理整棵子樹；受管 Session v1 的遠端刪除須經確認。一般 Card 的本地對話刪除不代表遠端資料清除。一般使用者 Session 不會因閒置自動過期。

## 教材對照

[教材第 03 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch03-state.md)：教材分離程序初始化狀態與互動狀態。本平台依程序、Session、Run、遠端 Task 及 Web 畫面分工，不把所有狀態都放進一個 SDK Session；持久檔案與記憶體快取的責任須分清楚。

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
| 遠端 direct 的 binding、Task 對應與 UI 歷史 | 入口 Orchestrator | Session 索引與持久 Run 事件 |
| 模型對話歷史 | Runner `JsonlSessionManager` | 每個 Session 一個 JSONL |
| A2A Task 與 context／operation journal | Runner | `/sessions/a2a/tasks`、`/sessions/a2a/contexts`（參考容器路徑） |
| 執行中的 `AgentSession` | Runner | 記憶體 `_sessions` Map |
| Prompt 鎖與取消控制 | Runner | 記憶體 Set／Map |
| 委派結果快取 | Orchestrator `A2AClient` | 記憶體，5 分鐘後清除 |
| Agent 登錄表 | Orchestrator | 記憶體，`agent.json` 變更時重載 |
| 排程工作與執行紀錄 | `PgTaskStore` | PostgreSQL |
| WebSocket 連線 | Orchestrator | 記憶體，依使用者（或 IP）計數 |

程式位置：[`src/session/session-store.ts`](../../src/session/session-store.ts)、[`container/runner/src/session-manager.ts`](../../container/runner/src/session-manager.ts)、[`src/scheduler/task-store.ts`](../../src/scheduler/task-store.ts)。

### Run 的持久化

- 每次 prompt 或委派都有一個 `runId`，並帶 deadline。
- Run 狀態寫到磁碟；Orchestrator 重啟後對帳遺留 Run。受管遠端 direct 可重新連到原 binding／operation；標準服務沒有這項保證，不重送結果不明的 Message。
- 委派結果的記憶體快取只是加速用；重啟後改由 Session 的 Run API 查詢。

### 刪除規則

- 刪除父 Session 時，連同所有子 Session 一起處理。
- 同一使用者的子樹先標記 `deleting` 並保存 tombstone。本機 Session 請 Runner 刪除；受管遠端 direct 請 Runner 以 Session v1 DELETE 清理 context。遠端委派 child 可使用 Card 宣告的 `delegatedDeletion` 與固定刪除 binding 清理該主體的 Task。
- 應清理的端點未確認時回 `202 SESSION_DELETE_PENDING`，由背景定期重試。普通 Card direct 只清本地記錄；標準 A2A 不保證遠端 context 能被刪除。
- Runner 刪除時若執行中的 Run 在 `cancelGraceMs` 內沒停下，回 `409 STOP_UNCONFIRMED` 並保留歷史，讓上層重試。

### 保留規則

- Session 不會因閒置自動過期。

目前共用儲存 cwd 為 `/agent-data/<userId>`，同一使用者的 Agent／Session 共用檔案樹，不另建每個 Session 的檔案目錄。Session 只關聯檔案參照，刪除對話不刪 NAS 檔案；JSONL、Task、operation journal 與 subagent 中間狀態保留於節點執行資料區。管理規則見 [ARCHITECTURE.md](../ARCHITECTURE.md#對話管理)。

## 後續改善與驗收

- 目前 SessionStore 與鎖只支援單一程序擁有對應資料；若要多副本需另設計共享索引、鎖與一致性。
- 後續狀態變更持續驗收重啟對帳、刪除與遲到寫入競態；不把快取視為持久完成紀錄。

## 相關文件

- [Agent Loop](05-agent-loop.md)：Run 的終止與回捲
- [並行](07-concurrency.md)：Session 鎖與取消
- [遠端與跨主機](16-remote.md)：跨主機刪除與 Session 代理
