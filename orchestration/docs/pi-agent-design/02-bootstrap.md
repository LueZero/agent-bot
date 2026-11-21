# Ch.02 — 啟動流程

這篇說明 Orchestrator、Runner 與各 Agent 容器啟動時依序做了什麼，以及還缺哪些可觀測與可回滾的設計。適合要部署、除錯啟動問題或修改初始化程式的人。

對照教材：*claude-code-from-source* Ch.02 Bootstrap。

## 本篇重點

- **判定：部分符合。** 三種程序都有清楚的啟動順序，正式環境秘密會在啟動時檢查。
- 缺少啟動階段量測、資料格式遷移（migration）機制與明確的信任邊界。
- 專用 Agent 容器的背景服務仍以 root 啟動，且多處使用 `umask 0000`。

## 設計原則（教材）

- 盡早分流快速路徑，不載入用不到的模組。
- 可以安全重疊的 I/O 與 CPU 初始化並行進行。
- 讀取不受信任的設定前，先建立同意（consent）邊界。
- 初始化必須可重複執行（idempotent）。
- 啟動期間收到的輸入不可遺失。
- 資料遷移要有版本、順序與失敗策略。

## pi 框架提供什麼

- `AuthStorage`、`ModelRegistry`：Provider 登入狀態與模型清單。
- `SettingsManager`：壓縮、重試、傳輸等設定。
- `createAgentSession()`：組合 ResourceLoader、模型、工具與 Session 管理。
- pi 不負責 HTTP 服務、秘密檢查或容器生命週期，這些都由平台處理。

## 本平台怎麼用

### Orchestrator（[`src/index.ts`](../../src/index.ts)）

1. 載入 `.env`；`assertProductionSecrets()` 檢查正式環境秘密，`readNodePolicy()` 驗證 `agents/runtime-policy.json`。
2. 建立 Session、上傳、log 目錄。
3. 載入 Agent 登錄表並監看 `agent.json` 變更（自動熱重載）。
4. 初始化 SessionStore 與 FileService。
5. 啟動背景維護（不阻塞啟動）：對帳中斷的 Run、重試待刪除的 Session、清除孤兒委派子 Session。之後每小時執行一次，待刪除項另外每 5 分鐘重試。
6. 有資料庫設定時建立排程（`PgTaskStore`／`TaskScheduler`）與對話洞察。
7. 掛載限流、`/health`、登入、API、`/a2a`、靜態檔案與 WebSocket（`/api/ws`），最後開始監聽。

### Runner（[`container/runner/src/index.ts`](../../container/runner/src/index.ts)）

1. 讀取 `agent.json`。
2. 在 Docker 內自動把 Orchestrator 位址中的 `localhost` 改成 `host.docker.internal`。
3. 建立 `AuthStorage`、`ModelRegistry` 與預設模型。
4. 初始化 Session 管理器與每個 Session 的平台工具工廠。
5. 掛載 Runner 認證、Prompt Guard、Session／工作區／Prompt 路由，開始監聽。

每次建立新 Session 都會重新讀取 `agent.json` 與 `tools/`，所以修改模型或自訂工具後開新對話即可生效，不必重啟容器。

### 健康檢查

- Orchestrator 與 Runner 的 `/health` 都會實際寫入探測儲存區；寫入失敗回 `503 STORAGE_UNAVAILABLE`。
- Compose 設有 restart policy 與 healthcheck，詳見 [ARCHITECTURE.md](../ARCHITECTURE.md)。

### 專用 Agent 容器

需要額外依賴的專用代理人，其 entrypoint 會先啟動 Python、Node 等背景服務，再交給共用 entrypoint 以非 root 身分啟動 Runner。

## 限制與待補

- 沒有啟動檢查點、各階段耗時與失敗階段的指標。
- 初始化沒有統一的「可重複執行」契約；多個背景程序的重啟責任不清楚。
- `agent.json`、`.env`、`AGENTS.md`、Skills 的信任邊界只靠部署假設，沒有同意流程或快照。
- 專用 Agent 的背景服務以 root 啟動，共用 entrypoint 只降低 Runner 本身的權限。
- 多個 entrypoint 使用 `umask 0000`，產生所有人可寫的檔案。
- 沒有 Session 資料或設定格式的遷移框架。
- Orchestrator 不等待必要的 Agent 就緒（readiness gate）；Compose 只宣告部分啟動依賴。

## 建議方向與驗收

建議：

- 定義啟動階段：設定 → 信任 → 儲存遷移 → 登錄表 → 傳輸 → 路由 → 就緒。
- 每階段輸出耗時、結果、錯誤碼；`/health` 區分存活（live）與就緒（ready）。
- 遷移使用版本表與單例鎖。
- 背景服務改用 supervisor 或一服務一容器，全部使用非 root UID。
- 讀取設定後產生 hash 快照，Session 保存該 hash，熱更新只影響新 Session。

驗收：

- 同一程序重複執行啟動流程，不會重複註冊路由、計時器或排程。
- 必要遷移失敗時不會進入就緒狀態。
- 啟動期間的輸入會被排隊，或明確回覆 `503`。
- 可從指標看出每個啟動階段與最慢的依賴。

## 相關文件

- [Ch.03 狀態](03-state.md)：啟動後建立的狀態與持久化
- [ARCHITECTURE.md](../ARCHITECTURE.md)：Compose 階段與服務依賴
- [SECURITY.md](../SECURITY.md)：正式環境必填秘密
