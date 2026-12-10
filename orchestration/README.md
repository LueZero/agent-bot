# Agent Bot Orchestration

一個 Web 聊天入口、一個中央 Orchestrator，以及可供使用者選擇、也可接受委派的代理人目錄。本機 Runner 的直接對話使用 Prompt SSE；遠端直接對話與所有委派都由 Orchestrator 透過 A2A SDK 呼叫目標。受管 Runner 可提供續接、停止與清理；相容的獨立 A2A 服務只需登錄 Card，不必部署 Pi 或共用 SMB。

文件入口：[docs/README.md](docs/README.md)。

公開文件只使用通用代理人與示範位址。對外發布時，請另行排除私有代理人、整合文件、實際部署設定與憑證，不要直接發布內部工作副本。

- [架構與流程](docs/ARCHITECTURE.md)：對話、委派、檔案與日誌管理。
- [代理人內部設計](docs/pi-agent-design/README.md)：執行迴圈、工具、狀態、資源與模型容量。
- [設定代理人](docs/AGENT.md)：模型、Skills、自訂工具及路由。
- [A2A 契約](docs/A2A.md)：Card、Task、遠端 Session，以及[標準附件與共用儲存參照](docs/A2A.md#附件傳遞)。
- [部署與維運](docs/DEPLOYMENT.md)：Compose、建置、啟停與網路。
- [共用 SMB 儲存](docs/SMB.md)：首次設定、Runner 更新、掛載排錯與資料匯入。
- [既有 Card 入口升級](docs/DEPLOYMENT.md#升級既有-card-入口)：先結束舊端點的工作，再登錄 Runner Card 並開新對話；舊 Session 不會自動搬移。

## 單機開發

Orchestrator 與 Runner 使用 Pi SDK 1.9.0，需 Node.js 22.19.0 或更新版本。複製 `.env.example` 為 `.env`，填入部署需要的值後執行：

```powershell
npm ci
```

依[儲存初始化步驟](docs/SMB.md#分享提供端只初始化全新的資料根目錄)準備資料目錄，再啟動：

```powershell
npm run dev
```

Agent 設定放在 `agents/<id>/`，依[設定手冊](docs/AGENT.md)啟動所需 Runner。模型 provider 與憑證由各 Agent 的配置及 SDK 登入資料提供。

## 建置與啟動

```powershell
npm run build
npm start
```

跨主機部署時，中央目錄登錄 Runner 自己的 Card URL；Runner 的 `ORCHESTRATOR_URL` 指回同一個中央入口。若使用共用檔案參照，依[共用 SMB 儲存手冊](docs/SMB.md)設定。匿名獨立服務請設定 `a2a.auth: "none"`；附件使用標準 A2A 檔案 Part。
