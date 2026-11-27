# Agent Bot Orchestration

以 pi AgentSession 為核心的多使用者代理人協調平台，提供直接對話、A2A 委派、對話管理及共用檔案存取。每個 Agent 有自己的 Runner、模型與配置。

文件入口：[docs/README.md](docs/README.md)。

- [架構與流程](docs/ARCHITECTURE.md)：對話、委派、檔案與日誌管理。
- [代理人內部設計](docs/pi-agent-design/README.md)：執行迴圈、工具、狀態、資源與模型容量。
- [設定代理人](docs/AGENT.md)：模型、Skills、自訂工具及路由。
- [A2A 契約](docs/A2A.md)：Card、Task、遠端 Session 與檔案參照。
- [部署與維運](docs/DEPLOYMENT.md)：Compose、共用 SMB、環境與資料匯入。

## 單機開發

複製 `.env.example` 為 `.env`，填入部署需要的值後執行：

```powershell
npm ci
npm run storage:init -- --root ./data/agent-data --domain shared-main
npm run dev
```

Agent 設定放在 `agents/<id>/`，依[設定手冊](docs/AGENT.md)啟動所需 Runner。模型 provider 與憑證由各 Agent 的配置及 SDK 登入資料提供。

## 建置與啟動

```powershell
npm run build
npm start
```

多主機部署以 A 的 `data/agent-data` 為唯一資料入口，A 將它分享為 SMB 並初始化一次。遠端 B 在 `.env` 填 A 的 SMB 位址與帳密，以 `docker compose -f docker-compose.yml -f docker-compose.smb.yml up -d` 將同一份資料掛入既有容器，不需再次初始化或新增 SMB Server 容器。A／B 的參數及完整步驟見[部署文件](docs/DEPLOYMENT.md#共用-smb-掛載)。
