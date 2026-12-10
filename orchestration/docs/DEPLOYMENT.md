# 部署與維運

本文件說明建置、啟停、網路、儲存與環境配置。平台資料流見[架構](ARCHITECTURE.md)，新增代理人見[設定手冊](AGENT.md)。

## Compose 變體與服務角色

| 檔案 | 環境 |
|---|---|
| `docker-compose.yml` | 開發／預設 |
| `docker-compose-qas.yml` | 測試 |
| `docker-compose-prod.yml` | 正式 |
| `docker-compose.smb.yml` | 選用的 SMB 掛載覆寫檔，見[共用 SMB 儲存手冊](SMB.md) |

依部署環境選擇自己的 Compose 主檔。公開範例使用[通用 Runner](AGENT.md#本機代理人)；不需要真實的服務清單或內部部署配置。

`agent-base` 是 Runner 基底映像，透過 build profile 建置；`orchestrator` 提供入口、A2A Client、Session 與檔案 API；`agent-<id>` 是各 Agent 的 Runner。需要額外程式的 Agent 依自己的 Dockerfile 與 entrypoint 擴充。

## Build 階段

在專案根目錄執行：

```powershell
docker compose --profile build build agent-base
docker compose build orchestrator
```

有專用 Dockerfile 的 Agent 另執行 `docker compose build agent-<id>`。若 Dockerfile 自行編譯或複製 Runner，Runner 變更後也須重建該映像。

前端在 `web` 專案建置。Orchestrator Dockerfile 複製 agents 配置進映像，建置內容須依部署的憑證管理方式準備。

## Start 階段

1. 配置 `.env`、代理人登錄與必要憑證。
2. 依[共用 SMB 儲存手冊](SMB.md#首次部署先決定資料在哪裡)準備資料目錄或分享。
3. 建置映像後啟動部署所需的服務；SMB 部署的更新指令見[共用 SMB 儲存手冊](SMB.md#更新既有-runner)。
4. 查詢 `/health`、`/api/agents` 及目標 Runner 健康狀態，再驗證對話與 A2A 流程。

參考 Compose 使用 depends_on 宣告啟動依賴，沒有 service_healthy 等待條件。Runner 接收新工作前仍須取得有效執行政策。

## Runtime 網路（現行部署）

- 只部署一個中央 Orchestrator。每個受管 Runner 的 `ORCHESTRATOR_URL` 都指回它；同一個 Compose network 內通常為 `http://orchestrator:9999`，遠端 Runner 則使用可連回中央入口的地址。
- 本機 Agent 用 endpoint 登錄；Docker 內將 localhost／127.0.0.1 改為 `agent-<id>:9999`。
- 中央目錄用 `a2a.cardUrl` 登錄遠端 Runner 或獨立服務。受管 Runner 直接提供 `/.well-known/agent-card.json`；獨立服務可提供其他 Card URL。地址必須從中央入口可達；Docker 對 loopback 的主機映射只適用同一實體機。
- 直聊與委派都呼叫 Card 宣告的 `HTTP+JSON` 介面。Runner 依 Card 請求的協定與 Host（含 port）產生服務與選用的 Session v1 管理 URL；後續端點與 Card 須同 origin，請求不跟隨 redirect。
- 若在反向代理終止 TLS，請從中央入口讀取**實際發布的 Card**，確認 `supportedInterfaces[].url` 及 Session v1 的 `params.baseUrl` 都使用 Card 的對外 HTTPS origin（協定、主機、port 均相同）。只把原 Host 轉給後方的 HTTP Runner 不會把 `http` 改成 `https`；必要時由代理提供正確列出外部 HTTPS URL 的 Card，並將對應路由轉給 Runner。不要關閉同 origin 檢查或無條件信任轉送標頭。
- 獨立 Card 與 RPC 均接受匿名請求時，在 `cardUrl` 旁設 `"auth": "none"`。不要將省略此欄的受管設定套用到獨立站點。認證與能力限制見 [A2A 契約](A2A.md#認證與相容性)。

Runner 保留獨立 host port，服務 API 要求共用密鑰；使用者前台經 Orchestrator。信任邊界見 [SECURITY.md](SECURITY.md#agent-runner-網路現況)。

### 升級既有 Card 入口

1. 在舊中介端點仍可用時，先完成或確認停止指向它的受管 Run。需要清理的 Session 也在切換前清理，等待遠端確認。
2. 在中央目錄將 alias 的 `a2a.cardUrl` 更新為中央可直達的 Runner Card；確認該 Runner 的 `ORCHESTRATOR_URL` 指回同一中央入口。不需新增協調者或在主機間交換另一套簽章金鑰。
3. 重新選取 alias 並**建立新對話**。舊 Session 固定保存建立時的端點，不會因修改目錄而自動改綁或搬移遠端歷史。API 建立新對話時只送 `{"agentId":"<alias>"}`，省略 `sessionId`，由中央分配。

## Volume 階段

| 程序 | 掛載 | 用途 |
|---|---|---|
| Runner | agents/<id> → /agent-config | Agent 配置、Skills、工具與子代理人定義；dev 為唯讀，qas／prod 為讀寫 |
| Runner | data/sessions/agents/<id> → /sessions | 模型歷史、metadata、Run、政策及 A2A 執行資料 |
| Runner | logs/agents → /logs/agents | 各 Agent 日誌 |
| Runner | 使用者 pi 認證目錄 → /home/node/.pi/agent | SDK 登入與模型配置，依部署需求掛載 |
| Orchestrator | data/sessions → /app/data/sessions | Session 索引、tombstone、Run 及入口歷史 |
| Orchestrator | agents → /app/agents | 登錄與執行政策，唯讀 |
| Orchestrator | 專案目錄（ORCHESTRATION_HOST_DIR） | Compose 管理所需設定，唯讀 |
| Orchestrator | /var/run/docker.sock | Docker daemon 管理，API 限管理員 |
| 兩者 | 本機來源或 CIFS volume → /agent-data | 共用使用者檔案樹，讀寫 |

SessionStore、Run 與 operation journal 的鎖是單一程序內的控制；多個副本不能共用同一份 Session 資料目錄。共用 SMB 用於檔案內容，並不改變 Session 執行資料的程序歸屬。

Orchestrator 檔案日誌目前在容器 `/app/logs`，三份 Compose 未掛載此目錄；Runner 日誌有上述主機掛載。產生、查閱及保留方式見[日誌管理](ARCHITECTURE.md#日誌管理)。

## Health 與 Restart 階段

- Orchestrator 與 Runner 的 /health 檢查 Session 目錄、儲存識別及共用目錄寫入，失敗回 503 STORAGE_UNAVAILABLE。
- 健康檢查不包含模型、資料庫與所有背景服務；自訂 Agent 的額外探針依其 Compose 配置。
- 參考常駐服務使用 restart: unless-stopped。重啟後由 Session、Run、Task 與 operation 紀錄恢復／對帳。

## Stop 與清理階段

Orchestrator 收到 SIGINT／SIGTERM 時停止 Scheduler 與配置監看、關閉 HTTP 伺服器後結束。目前停止服務不等於所有外部工作都已確認完成；維護時先觀察 Run 狀態並取消需要停止的工作。

受管 Session v1 可以持久 operation 續接；普通 Card 無此保證，不重送結果不明的工作。刪除本地對話不表示獨立服務已刪除資料。對話刪除、停止確認與檔案保留見[對話管理](ARCHITECTURE.md#對話管理)。容器重建前依[日誌管理](ARCHITECTURE.md#日誌管理)匯出需要保存的容器內日誌。

## 環境變數

Compose 要求 JWT_SECRET 與 A2A_SHARED_SECRET；production 啟動另要求有效 API_KEY。詳見[密鑰驗證](SECURITY.md#生產環境密鑰強制驗證)。

將 `ORCHESTRATOR_BASE_URL` 設為受管 Runner 和附件接收端都能連到的穩定入口（含協定及必要的連接埠；正式使用 HTTPS）。中央與 Runner 使用同一個值。此網址同時識別受管 Session 的簽發者，請在建立對話前確定並保持穩定。

| 變數 | 用途 |
|---|---|
| MEMBER_JWT_SECRET | 會員 JWT 驗簽，省略時沿用 JWT_SECRET |
| DELEGATION_CAPABILITY_SECRET | 委派簽章，省略時沿用 A2A_SHARED_SECRET |
| ORCHESTRATOR_BASE_URL | 受管 Session 的簽發者識別及短效附件下載基址；受管對話已建立時請保持不變。 |
| ORCHESTRATION_HOST_DIR | Compose 管理使用的主機專案路徑 |
| ORCHESTRATOR_URL | 受管 Runner 可連回同一中央 Orchestrator 的入口 URL |
| 檔案儲存與 SMB 變數 | 見[共用 SMB 儲存手冊](SMB.md#docker-掛載端每台主機只設定一次) |
| LOGS_DIR | Orchestrator 日誌目錄，預設專案 logs |
| RUNNER_LOGS_DIR | Runner 日誌目錄，預設 SESSIONS_DIR/logs；Compose 依 Agent 指定 |
| RUNNER_LOG_FULL_PROVIDER_REQUESTS | 完整模型請求除錯，預設 false |
| MAX_FILE_SIZE_MB | 上傳單檔上限，預設 10 |
| DB_HOST 等 DB_* | 啟用排程與洞察的 PostgreSQL 連線 |

Agent 模型、工具與委派設定放在 agent.json，見[設定手冊](AGENT.md)。
