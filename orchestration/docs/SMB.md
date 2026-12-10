# 共用 SMB 儲存：設定、更新與排錯

## 更新既有 Runner

中央 Orchestrator 已在運行、Runner 使用同一個既有 SMB 分享且映像已建好時，可以只重建指定的 Runner 容器，不重啟中央、不重建映像，也不重新初始化 SMB。重建容器會中斷正在執行的 Run，更新前請先等它們結束，或用平台停止並確認。

從專案根目錄執行。`agent-my-agent` 是[新增代理人範例](AGENT.md#本機代理人)的服務名，不是預先安裝的 Runner。請將 `$services` 換成自己部署的 Compose 服務名稱；要同時更新多個 Runner，就在陣列中列出它們。若使用其他環境檔或 Compose 主檔，也請一併替換。

```powershell
$dc = @('-p','orchestration','--env-file','.\.env',
        '-f','.\docker-compose.yml','-f','.\docker-compose.smb.yml')
$services = @('agent-my-agent')

docker compose @dc up -d --no-deps --no-build --force-recreate @services
docker compose @dc ps @services
```

| 指令／參數 | 實際作用 |
|---|---|
| `@dc`、`@services` | 分別展開共用 Compose 參數和要操作的服務清單。`>>` 是 PowerShell 的續行提示，不是指令內容。 |
| `-p orchestration` | 選定 Compose 專案。請沿用既有名稱；換名稱不會接管舊容器，且固定的容器名稱可能衝突。此例的 SMB volume 預設叫 `orchestration_agent-shared-smb`。 |
| `--env-file .\.env` | 讀取 Compose 變數，不會建立 `.env`，也不取代各服務個別宣告的 `env_file`。 |
| 兩個 `-f` | 先套用主檔，再以 SMB 覆寫檔替換 `/agent-data` 掛載。Session、日誌和代理人配置的掛載不變；覆寫檔不會建立 SMB Server。 |
| `--profile <profile>` | 明確指定 Runner 服務名時，Compose 會啟用該服務，不須另加 profile。若維運流程依賴額外 profiles，將自己部署的 profiles 加入 `$dc`。 |
| `up -d --no-deps` | 在背景啟動清單內的 Runner，不自動啟動其依賴或中央服務。 |
| `--no-build --force-recreate` | 不建置映像，強制替換容器，讓 `.env` 或 Compose 變更套用。既有資料掛載保留；**重建容器不等於重建 SMB volume**。若一定要使用本機既有映像且不允許拉取，可另加 `--pull never`。 |
| `ps` | 查看容器狀態；`up -d` 返回不代表已健康，也不代表中央與 Runner 讀的是同一份分享。 |

執行前可用 `docker compose @dc config --quiet @services` 驗證配置，不啟動服務也不印出設定值。如果 `up` 報錯，先處理錯誤再看 `ps`；`ps` 顯示原容器仍在運行，也不代表更新成功。

**依變更選做法：**

- **只改 `.env` 或服務設定：** 沿用上面的 `up --no-build --force-recreate`，只在 `$services` 列出受影響的 Runner。
- **更新 Runner 程式或共用基底映像：** 先執行 `npm run build:agent-base`。如果 Runner 使用自己的 Dockerfile 並繼承此基底，再用 `docker compose @dc build <服務名稱>` 建置該映像，最後執行上面的 `up`。直接使用 `agent-base:latest` 的 Runner 不用另外建置。
- **沒改設定或映像、只想重啟：** `docker compose @dc restart @services`。`restart` 不會讀入新的容器環境或改變掛載。
- **改 SMB 位址或帳密：** 先看[更換 SMB 連線設定](#更換-smb-連線設定)，不要只重建容器。

## 首次部署：先決定資料在哪裡

| 位置 | 設定方式 |
|---|---|
| Docker 與資料同機，或主機已經把分享掛成 Docker 可讀的目錄 | 用一般 Compose，不加 SMB 覆寫檔。`SMB_HOST_PATH` 指向主機的資料目錄，預設 `./data/agent-data`。Windows 網路磁碟機須確認 Docker Engine 也能讀，不能只看檔案總管。 |
| Docker 直接連既有 SMB 分享 | 節點 `.env` 填下方的 SMB 參數，使用一般 Compose 加 `docker-compose.smb.yml`。Windows Docker Desktop 使用 Linux containers；Linux Docker Engine 需支援 CIFS。 |
| Windows 用 Node.js 直接跑中央，資料在遠端 SMB | 在中央的 `.env` 設 `FILE_ROOT='\\192.0.2.10\agent-data'`。Node 使用啟動程序的 Windows 身分讀寫，不用 Docker 的 SMB 帳密。搭配容器 Runner 時，設 `CONTAINER_FILE_ROOT=/agent-data`，且容器必須掛載同一份分享。 |

`SMB_SHARE` 指向**檔案伺服器**。`ORCHESTRATOR_URL` 指向**唯一的中央協調者**：例如同一台 Windows 主機上的中央為 `http://host.docker.internal:9000`，同一 Compose 網路內才用 `http://orchestrator:9999`。[`ORCHESTRATOR_BASE_URL`](DEPLOYMENT.md#環境變數) 則是中央的穩定對外入口，不是 SMB 位址。獨立 A2A Card 不需要掛載平台 SMB。

### 分享提供端：只初始化全新的資料根目錄

1. 如需提供網路分享，由 Windows SMB 或 Linux Samba 將資料目錄分享給 Docker 主機，例如分享名 `agent-data`。限制可連 TCP 445 的來源，給專用 SMB 帳號必要的讀寫權限；專案不會開設分享或建立帳號。
2. 裝好專案依賴後，在有實際資料根目錄寫入權限的主機上初始化一次。從專案根目錄執行下例會初始化預設本機資料夾；若資料在其他位置請替換 `--root`，且 `--domain` 必須與部署的設定一致。

```powershell
npm run storage:init -- --root .\data\agent-data --domain shared-main
```

此命令建立 `.agent-storage.json` 儲存識別，不建立 SMB 服務。若已是初始化過的分享，新增 Runner、重新啟動或更新時都不用再跑；搬移既有儲存時應連同標記搬移。**看不到標記時先查掛載與權限，不要對錯誤的本機路徑初始化。**

### Docker 掛載端：每台主機只設定一次

在專案根目錄的 `.env` 設定（範例 IP 和帳密請替換）：

```dotenv
SMB_SHARE=//192.0.2.10/agent-data
SMB_USERNAME=agentfiles
SMB_PASSWORD='replace-with-your-password'
STORAGE_DOMAIN_ID=shared-main
```

| 設定 | 何時需要 |
|---|---|
| `SMB_SHARE`、`SMB_USERNAME`、`SMB_PASSWORD` | Docker 直接掛載時必填。分享用 `//主機/分享名稱` 格式；這是 SMB 帳密，不是平台帳密。 |
| `STORAGE_DOMAIN_ID` | 所有使用同一資料的 Orchestrator 與 Runner 都要和 `.agent-storage.json` 相符；名稱相同不代表實際掛到同一份資料。 |
| `SMB_DOMAIN` | 登入需要 Windows 電腦名稱或網域時才設定。 |
| `SMB_SERVER_ADDR` | 分享用主機名稱且 Docker 需要明確指定可達 IP 時才設定；`SMB_SHARE` 已填 IP 時可留空。 |
| `SMB_HOST_PATH` | 只有一般 Compose 的主機目錄掛載需要；SMB 覆寫檔會取代它。 |
| `FILE_ROOT`、`CONTAINER_FILE_ROOT` | `FILE_ROOT` 是直接在主機執行的中央所見路徑；搭配容器 Runner 時 `CONTAINER_FILE_ROOT=/agent-data`。Compose 內的 `FILE_ROOT` 已設為 `/agent-data`。 |

只填 `.env` 而沒加覆寫檔，Docker 不會直連 SMB。帳密含 `$` 或 `#` 時用單引號；掛載選項用逗號分隔，帳密含逗號時改用主機預先掛載。不要提交 `.env` 或貼出完整 `compose config`／`volume inspect` 輸出：Docker 管理者能從掛載選項看見帳密。

### 首次啟動

先依[部署建置順序](DEPLOYMENT.md#build-階段)建好要用的映像，再沿用[更新指令](#更新既有-runner)的 `$dc` 與 `$services`。只部署遠端 Runner 時，將 `ORCHESTRATOR_URL` 指向已在運行的中央，再執行 `docker compose @dc up -d --no-deps --no-build @services`。首次啟動不用加 `--force-recreate`。若中央也在 Docker，只在中央主機啟動 `orchestrator`，並使用與 Runner 一致的儲存來源。

## 更新後驗證與排錯

在同一個 PowerShell 使用上面的 `$dc` 與 `$services`。

```powershell
docker compose @dc ps -a @services
docker compose @dc logs --tail 80 @services
```

若 Runner 有對主機發布連接埠，可用 `docker compose @dc port $services[0] 9999` 查詢第一個服務的映射，再從主機呼叫其 `/health`；其他服務依序查驗。

- **找不到 `.env`：** 在專案根目錄執行 `Test-Path .\.env`。若確定是首次配置且檔案不存在，再以 [`.env.example`](../.env.example) 為範本建立並填值，不覆蓋既有設定。Compose 驗證也可能會讀到其他服務的必填 `env_file`；依錯誤訊息檢查對應環境的設定，不要用空檔掩蓋設定缺漏。
- **`Shared storage is not initialized or mounted at /agent-data`：** entrypoint 無法讀取 `/agent-data/.agent-storage.json`。先確認第二個 `-f` 沒漏、容器實際掛載的是預期的 volume、SMB 帳號能讀到分享根目錄。若是 Docker 報 `failed to mount`，先查 TCP 445、分享名、SMB 帳密及權限；此時 Runner 可能還沒啟動，所以沒有 Runner 日誌。
- **`503 STORAGE_UNAVAILABLE` 或附件可以上傳但 Runner 找不到：** 檢查中央的 `FILE_ROOT`、Runner 的實際 `/agent-data` 掛載及 `STORAGE_DOMAIN_ID`。用測試帳號上傳一份可丟棄的檔案，讓指定 Runner 讀取，再讓它產出測試檔並從平台下載核對內容；有 `healthy` 或同名儲存域不代表掛的是同一份資料。

不用顯示 SMB 密碼就能查看第一個 Runner 的實際掛載：

```powershell
docker compose @dc ps -a -q $services[0] | ForEach-Object {
    docker inspect --format '{{range .Mounts}}{{println .Destination .Type .Name .Source}}{{end}}' $_ |
        Select-String '^/agent-data '
}
```

## 更換 SMB 連線設定

Docker 會沿用同名 volume 的掛載選項。改 `SMB_SHARE`、登入網域或帳密後，`restart`、`--force-recreate` 都不會更新舊 volume。先排定維護時間、確認沒有進行中的 Run 並備份；若是搬資料，也要先備妥新分享上的資料與標記。不要用 `down -v` 清理整個專案。

1. 先確認 volume 的實際名稱和**所有**引用它的容器，包含已停止的容器；下例只適用上述 `-p orchestration`。

   ```powershell
   $volume = 'orchestration_agent-shared-smb'
   docker volume inspect --format '{{.Name}} {{.Driver}} {{.Options.type}} {{.Options.device}}' $volume
   docker ps -a --filter "volume=$volume" --format '{{.Names}}'
   ```

2. 停止並移除引用該 volume 的容器，才能更換掛載定義。只有在清單**全是本次維護的 Runner**，且 `$services` 完整對應這些容器時，才執行下例；若有中央容器、不同 Compose 專案或其他服務，先確認維護範圍。

   ```powershell
   docker compose @dc stop @services
   docker compose @dc rm -f @services
   docker ps -a --filter "volume=$volume" --format '{{.Names}}'
   ```

3. 上一步確認已無引用，且驗證這是預期的 `cifs` 掛載後，只移除**這個** Docker volume 定義：`docker volume rm $volume`。此操作針對掛載定義，不是刪除 SMB 伺服器上的檔案。填好新設定，再用原部署的 Compose 參數重建受影響服務；若只有 Runner，就用[更新指令](#更新既有-runner)。最後驗證健康和檔案內容。

如果中央直接在 Windows 主機執行，換分享時也要更新中央的 `FILE_ROOT`；換帳密時確認啟動中央的 Windows 身分仍有讀寫權限。

## 匯入既有使用者資料

先停止來源寫入並備份。以下 `--root` 指向實際資料根目錄；如果主機直接使用 SMB，可換成具有寫入權限的 UNC 路徑。匯入工具預設只預覽，加 `--apply` 才會複製。上傳索引依 `uploadedBy` 映射使用者，不從目錄名稱猜身分。

```powershell
npm run storage:migrate -- --root .\data\agent-data --domain shared-main --uploads-root .\data\workspace\uploads
```

匯入既有產出需明確指定使用者；可用 `--prefix` 保留任務層級或避開同名：

```powershell
npm run storage:migrate -- --root .\data\agent-data --domain shared-main --workspace-root "來源產出目錄" --user-id "使用者ID" --prefix "任務前綴"
```

預覽不建立使用者目錄。實際匯入保留原檔、同內容略過、內容不同則回報衝突（exit 2），不覆寫目的檔。`--report` 可輸出新的 JSON 報告；symlink、配置及插件狀態略過。匯入後從新清單重選檔案，既有 fileId 不會改寫。上傳中的隱藏 `.upload-*` 檔不會出現在使用者清單；若寫入中斷留下鎖，先確認沒有其他程序正在寫入，再處理。

## 新增需要共用儲存的 Runner

在[一般 Compose 的服務設定](AGENT.md#本機代理人)保留 `/agent-data` 的主機目錄掛載，並將新服務加入自己部署的 SMB 覆寫檔 `services`（例如 `agent-my-agent: *smb-mount`）。執行 [儲存部署測試](../test/shared-storage-deployment.test.mjs)，確認各環境的服務都被覆蓋。檔案 API 和 Agent 執行的權限邊界見[安全說明](SECURITY.md#部署邊界)。
