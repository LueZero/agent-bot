# 啟動流程

這篇說明 Orchestrator、Runner 與各 Agent 容器啟動時依序做了什麼。適合要部署、除錯啟動問題或修改初始化程式的人。

## 本篇重點

- 三種程序都有清楚的啟動順序，正式環境秘密會在啟動時檢查。
- 專用 Agent 容器的背景服務仍以 root 啟動，且多處使用 `umask 0000`。

## 教材對照

[教材第 02 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch02-bootstrap.md)：教材將啟動分階段，區分必要初始化、可平行工作與信任來源。本平台是常駐 HTTP 服務，採設定／政策、儲存、索引、路由與背景維護的啟動流程；不採教材 CLI 的 fast-path 分派。

## pi 框架提供什麼

- `AuthStorage`、`ModelRegistry`：Provider 登入狀態與模型清單。
- `SettingsManager`：壓縮、重試、傳輸等設定。
- `createAgentSession()`：組合 ResourceLoader、模型、工具與 Session 管理。
- pi 不負責 HTTP 服務、秘密檢查或容器生命週期，這些都由平台處理。

## 本平台怎麼用

### Orchestrator（[`src/index.ts`](../../src/index.ts)）

1. 載入 `.env`；`assertProductionSecrets()` 檢查正式環境秘密，`readNodePolicy()` 驗證 `agents/runtime-policy.json`。
2. 建立 Session 與 log 目錄，驗證共用儲存識別與可用性。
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
5. 初始化持久 A2A TaskStore 與 Session journal，掛載 Runner 認證、Prompt Guard、Session／工作區／Prompt 路由、Agent Card、A2A protocol 與 Session v1 路由，開始監聽。

新 Session 重新讀取 agent.json、角色與資源清單。新增工具檔可在新 Session 載入；既有工具模組受 Node import cache 影響，修改後需重啟 Runner 清除快取。

### 健康檢查

- Orchestrator 與 Runner 的 `/health` 都會實際寫入探測儲存區；寫入失敗回 `503 STORAGE_UNAVAILABLE`。
- Compose 設有 restart policy 與 healthcheck，詳見 [DEPLOYMENT.md](../DEPLOYMENT.md)。

### 專用 Agent 容器

需要額外依賴的專用代理人，其 entrypoint 會先啟動 Python、Node 等背景服務，再交給共用 entrypoint 以非 root 身分啟動 Runner。

## 後續改善與驗收

- 補啟動各階段耗時與 ready 條件的基準，區分儲存／政策尚未就緒和背景維護仍在進行。
- 若增加可執行的外部配置，先定義信任來源與載入時機；驗收初始化失敗不接新工作、背景失敗可觀察。

## 相關文件

- [狀態](03-state.md)：啟動後建立的狀態與持久化
- [DEPLOYMENT.md](../DEPLOYMENT.md)：Compose 階段與服務依賴
- [SECURITY.md](../SECURITY.md)：正式環境必填秘密
