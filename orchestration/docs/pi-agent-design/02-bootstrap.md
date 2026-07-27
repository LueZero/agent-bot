# Ch.02 — 啟動與 Bootstrap Pipeline

教學來源：[ch02-bootstrap.md](../claude-code-from-source/book/ch02-bootstrap.md)

## 本章判定

**部分符合。** Orchestrator、Runner 與專業 Agent 都有可辨識的啟動階段，但尚未形成可量測、可遷移、可回滾且明確標示 trust boundary 的 bootstrap pipeline。

## 教學原則

- 儘早分流 fast path，避免載入不需要的模組。
- 可安全的 I/O 與 CPU 初始化重疊。
- 在讀取不受信任的環境／專案設定前建立 consent boundary。
- 初始化必須 idempotent。
- 啟動輸入不可因非同步初始化而遺失。
- Migration 應有版本、順序與失敗策略。

## 現有啟動順序

### Orchestrator

1. `dotenv` 載入環境。
2. `assertProductionSecrets()` 檢查生產秘密。
3. 建立 Express/HTTP、AgentRegistry、SessionStore、FileService、A2A Router。
4. 視設定建立 PostgreSQL TaskStore/Scheduler 與 InsightStore。
5. 掛載 rate limit、auth、API、static、WebSocket。
6. 啟動 HTTP listener、WebSocket heartbeat 與 scheduler。

主入口：[`src/index.ts`](../../src/index.ts)

### Runner

1. 讀取 `agent.json`。
2. 查詢可用 Agent 清單。
3. 建立 AuthStorage、ModelRegistry、Model。
4. 初始化 SessionManager 與 per-session custom tool factory。
5. 掛載 Prompt Guard、Session/Workspace/Prompt routes。
6. 啟動 listener。

主入口：[`container/runner/src/index.ts`](../../container/runner/src/index.ts)

### 專業容器

部分 Agent entrypoint 先啟動 Python、Node、MediaMTX 等背景服務，再交給 base entrypoint 啟動 Runner。Compose 的階段與依賴另見 [`../ARCHITECTURE.md`](../ARCHITECTURE.md)。

## 符合項目

- 生產 secret 在 Orchestrator 啟動時有 fail-fast 檢查。
- Runner 在 listen 前先完成 agent/model/session dependencies。
- AgentRegistry 支援檔案變更 debounce reload。
- Compose 有 restart policy 與 healthcheck。

## 需補強／缺陷

- 沒有 startup checkpoint、duration、失敗階段與 p95/p99 指標。
- 初始化沒有統一 memoized/idempotent contract；多個背景程序的重啟責任不清。
- Agent config、`.env`、AGENTS/Skills 的 trust boundary 只靠部署假設，沒有 consent/snapshot。
- 專業 entrypoint 以 root 啟動背景程序，base entrypoint 只降低 Runner 權限。
- 多處 `umask 0000`，啟動後產生 world-writable 檔案。
- 沒有 manifest/session metadata/schema migration framework。
- Orchestrator 沒有 health dependency gate 等待全部必要 Agent ready；reference Compose 只宣告部分容器啟動依賴。
- 沒有 API/model 預連線或明確 fast path；目前規模下可接受，但應先量測。

## 建議配置

- 定義 `BootstrapPhase`：config → trust → storage migration → registry → transports → routes → ready。
- 每階段輸出 duration、result、error code；`/health` 區分 live/readiness。
- 所有 migration 使用版本表與單例鎖。
- 背景服務使用 supervisor 或每服務一容器，全部使用非 root UID。
- 設定讀取後產生 hash snapshot，Session 保存 hash，熱更新只影響新 Session。

## 驗收

- 同一 process 重複呼叫 bootstrap 不會重複註冊、啟動 timer 或 scheduler。
- 任一必要 migration 失敗時不會進入 ready。
- 啟動期間輸入會被明確排隊或回覆 `503 STARTING`。
- 可由 metrics 看出每個啟動階段與最慢 dependency。
