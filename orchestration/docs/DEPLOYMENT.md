# 部署與維運

本文件說明建置、啟停、網路、儲存與環境配置。平台資料流見[架構](ARCHITECTURE.md)，新增代理人見[設定手冊](AGENT.md)。

## Compose 變體與服務角色

| 檔案 | 環境 |
|---|---|
| [docker-compose.yml](../docker-compose.yml) | 開發／預設 |
| [docker-compose-qas.yml](../docker-compose-qas.yml) | 測試 |
| [docker-compose-prod.yml](../docker-compose-prod.yml) | 正式 |
| [docker-compose.smb.yml](../docker-compose.smb.yml) | 遠端用戶端的選用覆寫檔：讓 Docker 以 SMB 位址及帳密掛載既有分享；不提供 SMB 伺服器 |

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
2. 選擇本機目錄或 SMB 直連模式。新 share 初始化一次；加入既有 share 的遠端節點不再初始化，見[共用 SMB 掛載](#共用-smb-掛載)。
3. 建置映像後啟動需要的服務；SMB 直連模式加上 `-f docker-compose.smb.yml`，完整命令見下節。
4. 查詢 `/health`、`/api/agents` 及目標 Runner 健康狀態，再驗證對話與 A2A 流程。

參考 Compose 使用 depends_on 宣告啟動依賴，沒有 service_healthy 等待條件。Runner 接收新工作前仍須取得有效執行政策。

## Runtime 網路（現行部署）

- Compose 使用專案預設 bridge network。Runner 的 `ORCHESTRATOR_URL` 指向所屬節點，通常為 `http://orchestrator:9999`。
- 本機 Agent 用 endpoint 登錄；Docker 內將 localhost／127.0.0.1 改為 `agent-<id>:9999`。
- 遠端 Agent 用 a2a.cardUrl 登錄，依 Card 的 interface 與 Session URL 呼叫。指向 loopback 的 Card URL 在 Docker 內會改為 host.docker.internal，僅適用同實體主機。
- 遠端目標只需在來源 `agent.json` 設定 `a2a.cardUrl`。Runner 直接公開時用各自的 IP＋port；Gateway 則使用 `/a2a/agents/<agentId>/.well-known/agent-card.json`。
- Runner／Gateway 依 Card 請求的協定與 Host（含 port）產生後續服務地址。Card、A2A 及 Session 管理 URL 須同 origin，請求不跟隨 redirect；使用其他節點實際可連線的地址。

Runner 保留獨立 host port，服務 API 要求共用密鑰；使用者前台經 Orchestrator。信任邊界見 [SECURITY.md](SECURITY.md#agent-runner-網路現況)。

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

## 共用 SMB 掛載

所有需要共用檔案的服務必須讀寫同一份資料。SMB Server 可以和協調者在同一台，也可以是獨立主機；它不需要執行協調者。以下 A 是提供分享的主機，B 是透過 Docker 掛載分享的主機。

| 項目 | 主機 A：提供 SMB | 主機 B：Docker 掛載 SMB |
|---|---|---|
| 資料來源 | 本機 `./data/agent-data` | A 分享的同一份資料 |
| 入口設定 | `SMB_HOST_PATH` | `SMB_SHARE=//A的IP/agent-data` 與 SMB 帳密 |
| 啟動檔案 | 有部署平台時用一般 Compose | 一般 Compose ＋ `docker-compose.smb.yml` |
| 儲存初始化 | 新分享做一次 | 不需要 |

### 主機 A：分享資料夾，初始化一次

1. 用 A 的作業系統將本專案 `data/agent-data` 分享為 **`agent-data`**，設定供 B 使用的 SMB 帳號及讀寫權限，允許 B 連入 TCP 445。Windows 使用系統 SMB 分享，Linux 可使用 Samba；專案不會自動建立分享。
2. 如果 A 也跑平台，使用以下本機預設值，不用填 `SMB_SHARE`、`SMB_USERNAME`、`SMB_PASSWORD`。若 A 只提供 SMB，不需要平台的 `.env`。

```dotenv
SMB_HOST_PATH=./data/agent-data
FILE_ROOT=./data/agent-data
STORAGE_DOMAIN_ID=shared-main
```

3. 如果資料是全新的，在有該目錄寫入權限的專案根目錄執行初始化。有既有資料時，遷移須連同 `.agent-storage.json` 一起搬移，不要重新初始化。

```powershell
npm run storage:init -- --root ./data/agent-data --domain shared-main
```

初始化只建立儲存識別 `.agent-storage.json`，不建立 SMB 服務或帳號。已初始化的分享在重啟、更新或 B 加入時都不必重做。

### 遠端 B：填中央入口，連到 A

假設 A 的 IP 為 `192.0.2.10`，分享名稱為 `agent-data`，則 `//192.0.2.10/agent-data` 就對應 **A 的 `data/agent-data`**。範例 IP 請換成 A 的實際位址。

B 的 `.env` 設定：

```dotenv
SMB_SHARE=//192.0.2.10/agent-data
SMB_USERNAME=agentfiles
SMB_PASSWORD='replace-with-your-password'
STORAGE_DOMAIN_ID=shared-main
```

在 B 專案根目錄啟動：

```powershell
docker compose -f docker-compose.yml -f docker-compose.smb.yml up -d
```

**`docker-compose.smb.yml` 只讓 B 的 Docker 連到 A，把分享掛進既有 Orchestrator／Runner 容器，不會新增 SMB Server 容器。** 它取代 B 的 `SMB_HOST_PATH` 掛載；只填 `.env` 而沒有加覆寫檔，不會啟用這個連線。

B 不執行 `storage:init`。入口與帳密在 B 的節點配置一次，各 Agent 沿用掛載；Runtime 再指定 `/agent-data/<userId>`，Agent 模型不需要各自知道 SMB IP 或密碼。

Windows Docker Desktop 使用 Linux containers；Linux Docker Engine 須支援 CIFS。qas／prod 將命令中的第一個檔案換成對應 Compose，後續 CLI 啟停與重建沿用同一組 `-f`。

### Windows 主機直接跑協調者（不透過 Docker）

若資料在另一台 SMB Server，協調者的 `.env` 填 `FILE_ROOT='\\192.0.2.10\agent-data'`，並讓 `STORAGE_DOMAIN_ID` 與分享上的標記一致。npm 程序用 Windows 的 SMB 登入身分讀寫，不使用 Docker 的 `SMB_USERNAME`／`SMB_PASSWORD`。若搭配容器 Runner，再設 `CONTAINER_FILE_ROOT=/agent-data`，且 Runner 也要將同一份資料掛到 `/agent-data`。

遠端 Runner 的 `ORCHESTRATOR_URL` 是它可連到的**協調者網址**，不是 `SMB_SHARE` 的檔案伺服器位址。

### 儲存參數重點

| 參數 | 誰需要填 | 重點 |
|---|---|---|
| `STORAGE_DOMAIN_ID` | A、B | 同一份儲存的識別，必須與 A 初始化值相同；不是 IP |
| `SMB_HOST_PATH` | A | 分享的本機資料夾，預設 `./data/agent-data`；B 上述連線方式會取代它 |
| `FILE_ROOT` | Orchestrator 直接跑在主機時 | 程式實際讀寫的主機目錄；Compose 內已固定 `/agent-data` |
| `CONTAINER_FILE_ROOT` | 主機 Orchestrator＋容器 Runner | 設 `/agent-data`，讓附件路徑對應容器；全容器部署不用另填 |
| `SMB_SHARE` | B 必填 | A 的網路入口，格式 `//A的IP/分享名稱` |
| `SMB_USERNAME`、`SMB_PASSWORD` | B 必填 | A 的 SMB 帳密，不是平台登入帳密 |
| `SMB_DOMAIN` | B 視帳號需要 | A 的 Windows 電腦名稱或網域，不需要則留空 |
| `SMB_SERVER_ADDR` | B 使用主機名稱時 | 填 A 可達的 IP；`SMB_SHARE` 已用 IP 時留空 |

### 其他掛載與維護事項

- B 若已由作業系統掛好 A 的分享，可改以 `SMB_HOST_PATH` 指向該目錄並使用一般 Compose；主機 Orchestrator 的 `FILE_ROOT` 也指向它。Windows 網路磁碟機須確認 Docker Engine 實際可讀，不能只以檔案總管看得到為準。
- 若附件能上傳但 Runner 回 `FILE_NOT_FOUND`，比對執行中容器 `/agent-data` 的實際 Mount 與 Orchestrator 的 `FILE_ROOT`。不同目錄可有同名 `STORAGE_DOMAIN_ID`，只看名稱或健康檢查不足以驗證共享；以測試帳號上傳可丟棄的檔案，確認該 Runner 可讀到同一份內容。不要重建標記檔來掩蓋掛載差異。
- `.env` 密碼含 `$` 或 `#` 時用單引號；帳密含逗號時採主機預先掛載。不要提交 `.env`，Docker 管理者仍可讀取 volume 掛載選項。
- Docker 會沿用既有 volume；修改 SMB 來源或帳密後，須先停止使用它的容器再重建掛載定義，單純 restart 不會更新參數。
- Runtime 檢查既有儲存識別與讀寫能力。檔案 API 與 Agent shell 的不同邊界見 [SECURITY.md](SECURITY.md#部署邊界)。Docker CIFS 掛載方式見 [Docker volumes](https://docs.docker.com/engine/storage/volumes/#create-cifssamba-volumes)。

### 資料匯入

匯入工具預設只產生預覽；加 `--apply` 才複製。上傳索引以 uploadedBy 決定使用者，不從淨化過的目錄名稱猜原始身分：

```powershell
npm run storage:migrate -- --root ./data/agent-data --domain shared-main --uploads-root .\data\workspace\uploads
npm run storage:migrate -- --root ./data/agent-data --domain shared-main --uploads-root .\data\workspace\uploads --apply
```

指定產出目錄的匯入須提供使用者，可用 prefix 保留任務層級或解決同名：

```powershell
npm run storage:migrate -- --root ./data/agent-data --workspace-root "來源產出目錄" --user-id "使用者ID" --prefix "任務前綴"
```

預覽不建立使用者目錄。實際匯入保留原始檔、同內容略過、不同內容回報衝突（exit 2），不覆寫目的檔。`--report` 可寫一份新的 JSON 報告；symlink、配置及插件狀態略過。匯入後從新清單重新選取檔案，既有 fileId 不自動改寫。

執行前停止來源寫入並備份。上傳中的隱藏 `.upload-*` 檔不列入使用者清單；若中斷留下 lock，維運確認沒有進行中寫入後再清理。

## Health 與 Restart 階段

- Orchestrator 與 Runner 的 /health 檢查 Session 目錄、儲存識別及共用目錄寫入，失敗回 503 STORAGE_UNAVAILABLE。
- 健康檢查不包含模型、資料庫與所有背景服務；自訂 Agent 的額外探針依其 Compose 配置。
- 參考常駐服務使用 restart: unless-stopped。重啟後由 Session、Run、Task 與 operation 紀錄恢復／對帳。

## Stop 與清理階段

Orchestrator 收到 SIGINT／SIGTERM 時停止 Scheduler 與配置監看、關閉 HTTP 伺服器後結束。目前停止服務不等於所有外部工作都已確認完成；維護時先觀察 Run 狀態並取消需要停止的工作。

遠端 direct 以持久 operation 續接；對帳流程處理遺留 Run，未知結果不自動重做副作用。對話刪除、停止確認與檔案保留見[對話管理](ARCHITECTURE.md#對話管理)。容器重建前依[日誌管理](ARCHITECTURE.md#日誌管理)匯出需要保存的容器內日誌。

## 環境變數

Compose 要求 JWT_SECRET 與 A2A_SHARED_SECRET；production 啟動另要求有效 API_KEY。詳見[密鑰驗證](SECURITY.md#生產環境密鑰強制驗證)。

| 變數 | 用途 |
|---|---|
| MEMBER_JWT_SECRET | 會員 JWT 驗簽，省略時沿用 JWT_SECRET |
| DELEGATION_CAPABILITY_SECRET | 委派簽章，省略時沿用 A2A_SHARED_SECRET |
| ORCHESTRATOR_BASE_URL | 穩定且唯一的節點識別與回呼 URL，亦用於 Session grant issuer |
| ORCHESTRATION_HOST_DIR | Compose 管理使用的主機專案路徑 |
| ORCHESTRATOR_URL | Runner 所屬節點的入口 URL |
| SMB_SHARE、SMB_USERNAME、SMB_PASSWORD、SMB_DOMAIN、SMB_SERVER_ADDR | Docker SMB 直連，見[共用 SMB 掛載](#共用-smb-掛載) |
| SMB_HOST_PATH、FILE_ROOT、STORAGE_DOMAIN_ID、CONTAINER_FILE_ROOT | 檔案根目錄與儲存識別，見[共用 SMB 掛載](#共用-smb-掛載) |
| LOGS_DIR | Orchestrator 日誌目錄，預設專案 logs |
| RUNNER_LOGS_DIR | Runner 日誌目錄，預設 SESSIONS_DIR/logs；Compose 依 Agent 指定 |
| RUNNER_LOG_FULL_PROVIDER_REQUESTS | 完整模型請求除錯，預設 false |
| MAX_FILE_SIZE_MB | 上傳單檔上限，預設 10 |
| SESSION_MAX_AGE_DAYS | Gateway 跨主機孤兒 child 的閒置門檻，預設 30 天 |
| DB_HOST 等 DB_* | 啟用排程與洞察的 PostgreSQL 連線 |

Agent 模型、工具與委派設定放在 agent.json，見[設定手冊](AGENT.md)。
