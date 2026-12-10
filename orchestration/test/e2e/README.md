# 檔案與對話生命週期實測

Docker 全流程測試使用合成代理人、測試模型及檔案，不使用部署的角色或服務設定。只驗證平台的 A2A 傳輸與委派授權時，可使用下方不依賴 Docker 的測試。

先安裝 Orchestrator／Runner 依賴並建置 agent-base 映像，再執行：

```powershell
npm ci
npm --prefix container/runner ci
npm run build:agent-base
npm run audit:files
```

全流程腳本建立獨立 Samba、Docker network／CIFS volume、一個中央 Orchestrator、三個受管 Runner，以及一個不掛 SMB、只提供標準 Card 的 [A2A Server](independent-card.mjs)。目錄中的受管遠端別名直接指向 Runner 本身的 Card；每個 Runner 都向同一個中央服務委派。中央與 Runner 的測試映像從各自的 lockfile 安裝依賴，不會覆蓋現有映像。Pi SDK 實際執行工具，但選擇工具與回覆的是固定回應的測試模型，不是正式 LLM。模型、Samba 和獨立代理人不發佈主機連接埠；不使用現有會員、Session、模型服務或 SMB 分享。

CIFS 參數由實際的 docker-compose.smb.yml 解析取得。中央服務與本機 Runner 直接掛載底層 Linux volume；遠端 Runner 透過 CIFS 存取同一個分享。測試涵蓋 CIFS 上傳、鎖定、改名、刪除、同名檔案的使用者隔離，以及 UTF-8 檔名。也檢查本機與遠端對話、委派和平行委派的檔案交付；在啟用委派的遠端對話中，Runner 以限於該次執行的憑證向中央服務委派，子對話歸屬中央別名與原使用者。刪除包含進行中的工作，並檢查 Session／Run／Task 不殘留。這些容器在同一主機模擬跨主機部署，不能取代兩台實機的網路及帳號驗收。

平台的查證提醒仍送給模型，但使用 Pi SDK 的隱藏自訂訊息。測試確認提醒確實觸發後續模型回應，不會在重新載入對話時多出一則使用者訊息。

UTF-8 對話附件案例會讓測試模型把 Runner 附件提示的完整路徑照抄進 `delegate_agent.filePaths`，再比對遠端產出的檔案。這只適用於本輪已選取、有檔案 ID 的附件；不是允許代理人指定任意絕對路徑。

檔案驗收從 HTTP 上傳開始：從回覆取出實際檔案卡、重新查詢聊天歷史、使用卡片上的連結下載，逐位元組比對內容。兩位使用者也會同時選同一個 Runner，用同名輸入、輸出及 Run ID，驗證各自收到自己的內容，看不到對方的聊天記錄。本機與受管遠端的第二輪訊息不提供上一輪結果，須從既有模型脈絡找回檔案卡；遠端案例會先重啟測試用的中央服務與 Runner。另在遠端執行中驗證忙碌回報及本人停止。

獨立代理人從標準 A2A Part 的短效 HTTP 網址下載附件；其回傳的 CSV 由中央匯入，不依賴平台檔案路徑。直聊驗證重播不重送；直聊與再次委派都驗證對方收到它自己分配的 context。另測試直聊與委派的外部 HTTP 工具：不掛 SMB 的模擬服務用 `ORCHESTRATOR_BASE_URL` 發行的網址下載 PNG，核對 SHA-256，並確認未選入本輪的檔案沒有送出。測試走 Web 後端 API，不操作瀏覽器，也不呼叫正式外部服務。

耐久測試分為本機直聊、交錯委派三種目標、受管遠端直聊、獨立 Card 直聊，每條路徑在同一對話連續 25 輪（每條 13 張不同 PNG）。受管 Runner 的測試模型支援圖像，驗證 Pi `read` 實際把 PNG 送進模型請求，並下載含 SHA-256 的產出；獨立 Card 下載公開票證、以標準檔案 Part 回傳原圖，再逐位元組比對。交錯委派直接驗證 `tool_end.fileArtifacts` 和還原後的 `fileArtifact` 歷史，發起委派的 Runner 不必複製檔案卡。逐輪檢查 Run 和對話延續，重播最後一輪不得重送，結尾再次下載之前的產出、檢查其他使用者無法存取，並驗證刪除對話不會刪掉使用者檔案。委派流程刻意加入派送前缺檔、已送達但漏回報等案例，檢查同輪修正、避免重送、獨立目標可繼續。受管遠端在第 13 輪前重啟測試用中央服務與 Runner。

若用真實模型驗收，使用已獲准測試、支援圖像與工具的 Qwen 模型與 OpenAI 相容端點。`AUDIT_LIVE_MODEL` 為 JSON，含 `baseUrl`（Docker 可達的私有 IPv4 測試位址，包含 `/v1`）、`id`、`contextWindow`；可加 `maxTokens` 設定單次輸出上限。再執行 `npm run audit:files`；結束後移除這個環境變數。此模式用隔離的 Pi `models.json` 宣告圖像能力，以合成色塊測試讀圖、回想上一輪、派工並交付檔案。交錯委派必須由目標 Runner 讀取 PNG 並寫出交付物，發起方不可代做。本機、交錯委派、受管遠端各試 25 輪，可用 `modes` 陣列指定執行順序或只跑部分路徑（例如 `["managed","mixed"]`）。若 Run 已完成但回覆未通過驗收，會記錄失敗並繼續；傳輸或 Run 狀態未確認則停止該路徑，不補送。任何驗收失敗仍回傳非零退出碼。此模式不使用正式 Session 或憑證，不連正式外部服務或第三方 Card。

若只需驗證 A2A 傳輸與委派授權，不需 Docker 或 SMB：`test/a2a-direct-session.test.mjs` 使用獨立 Runner 的 SDK 服務、真正的 `list_agents`／`delegate_agent` 工具和本機檔案；`test/delegation-a2a-sdk.test.mjs` 也涵蓋一般第三方 Card、附件的 HTTP 下載與外部工具的 HTTP 交付。安裝兩邊依賴後，可從專案根目錄在**新的 PowerShell** 執行以下指令。此測試不讀取部署 `.env`；測試服務只監聽 loopback，測試檔案會在結束時清除。

```powershell
$root = Join-Path $PWD ('.a2a-check-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory $root | Out-Null
$env:NODE_ENV = 'test'
$env:TMP = $env:TEMP = $root
$env:DOTENV_CONFIG_PATH = Join-Path $root 'nonexistent.env'
$env:LOGS_DIR = Join-Path $root 'logs'
$env:SESSION_ROOT = Join-Path $root 'central'
$env:SESSIONS_DIR = Join-Path $root 'runner'
$env:RUNNER_LOGS_DIR = Join-Path $root 'runner-logs'
$env:PI_CODING_AGENT_DIR = Join-Path $root 'pi'
$env:STORAGE_DOMAIN_ID = 'shared-main'
$env:ORCHESTRATOR_URL = 'http://127.0.0.1:1'
Remove-Item Env:FILE_ROOT -ErrorAction SilentlyContinue # setup.mjs 建立測試專用 share
$setup = ([uri](Get-Item 'test\setup.mjs').FullName).AbsoluteUri
try {
    node --import tsx/esm --import $setup --test --test-concurrency=1 test\a2a-direct-session.test.mjs test\delegation-a2a-sdk.test.mjs
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force
}
```

此為功能驗收，不測試 Agent shell 或多租戶執行隔離；成功不可解讀為具備此類隔離。退出碼 0 表示功能檢查通過，1 表示功能或環境錯誤。

腳本結束會移除自己建立的容器、network、CIFS volume 與測試映像，並保留輸出中的暫存證據目錄及 state.json。Docker CLI 不在 PATH 時可設定 DOCKER_BIN；Windows 預設亦會尋找常見 Docker Desktop 安裝位置。首次建立 Samba 測試映像需可取得 Alpine 套件。
