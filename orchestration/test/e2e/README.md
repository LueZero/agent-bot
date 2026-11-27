# 檔案與對話生命週期實測

先安裝 Orchestrator／Runner 依賴並建置 agent-base 映像，再執行：

```powershell
npm ci
npm --prefix container/runner ci
npm run build:agent-base
npm run audit:files
```

[file-session-audit.cjs](file-session-audit.cjs) 建立獨立 Samba、Docker network／CIFS volume、兩個容器化 Orchestrator 與三個 Runner。所有應用程式資料、模型回應及帳密皆為測試專用；不使用現有會員、Session、模型服務或 SMB 分享。

CIFS 參數由實際的 docker-compose.smb.yml 解析取得。分享底層為一個 Linux Docker volume；A 直接掛此 volume，B 的 Orchestrator 與 Runner 經 CIFS 存取它。檢查 CIFS 上新使用者首次上傳、鎖定、改名、刪除，以及同名檔案的使用者隔離、一般上傳與對話附件的中文檔名、一般上傳與對話附件的中文檔名、四種對話／委派檔案流程、反向委派、平行委派、執行中刪除、API 路徑邊界，以及完成刪除後 Session／Run／Task 不殘留。這是在同一主機用隔離節點模擬跨主機，不能取代兩台實機的網路及帳號驗收。

另以假使用者做 shell 跨目錄探測。退出碼 0 表示所有檢查通過，1 表示功能／環境錯誤，2 表示功能案例通過但 shell 隔離探測未通過；目前完整 share 的設計會回 2。此結果不能當成多租戶安全驗收通過。

腳本結束會移除自己建立的容器、network、CIFS volume 與測試映像，並保留輸出中的暫存證據目錄及 state.json。Docker CLI 不在 PATH 時可設定 DOCKER_BIN；Windows 預設亦會尋找常見 Docker Desktop 安裝位置。首次建立 Samba 測試映像需可取得 Alpine 套件。
