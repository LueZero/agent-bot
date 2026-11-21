# 測試報告 00001：代理人直接對話、委派與檔案交付

本報告記錄 [REQUIREMENT.md](REQUIREMENT.md) 的驗證結果，設計細節見 [DESIGN-SPEC.md](DESIGN-SPEC.md)。

## 目錄

1. [結論](#1-結論)
2. [測試環境](#2-測試環境)
3. [測試案例與結果](#3-測試案例與結果)
4. [測出並已修正的缺陷](#4-測出並已修正的缺陷)
5. [自動化測試涵蓋範圍](#5-自動化測試涵蓋範圍)
6. [資料生命週期與已知限制](#6-資料生命週期與已知限制)
7. [上線前待辦](#7-上線前待辦)
8. [如何重跑測試](#8-如何重跑測試)

## 1. 結論

| 項目 | 狀態 |
|---|---|
| 功能需求 R1 至 R13 | 已實作，端對端案例 T01 至 T30 全部通過 |
| 測出的缺陷 | 35 項（D1 至 D35），全部修正並驗證 |
| 單元測試 | Orchestrator 40/40 通過；Runner 39 通過、1 項在 Windows 跳過（需在 Linux 容器內執行） |
| 上線前待辦 | **2 項**，見[第 7 節](#7-上線前待辦) |

**上線前必須完成的兩項：**

1. **多對話並行（大內容）重測**：目前模型伺服器載入 32768 context、parallel 2，兩個平行槽共用同一份容量。3 個短對話並行全部成功，但 3 個大內容對話並行在重試 3 次後失敗。調整模型伺服器設定後必須重測。
2. **兩台實體主機的跨主機驗收**：跨主機案例都在同一台機器上以兩套 Orchestrator 模擬，真實網路、TLS／反向代理、主機時鐘差異尚未驗證。

## 2. 測試環境

| 項目 | 內容 |
|---|---|
| 日期 | 2026-11-20 至 2026-11-21 |
| 主機 A | Orchestrator `:9000`；協調者 `main`（`:8001`）與本機 worker（`:8002`），使用最新編譯的代理人映像 |
| 主機 B（模擬） | 同一台機器上的第二個 Orchestrator `:9001`，擁有獨立的 `agents/`、上傳區、工作區與 Session 目錄；遠端 worker 以獨立 Runner 容器執行（`:10108`） |
| 路由 | 主機 A 的遠端 worker 設 `remoteOrchestrator: http://localhost:9001`；主機 B 的 `main` 設 `remoteOrchestrator: http://localhost:9000` |
| 模型 | 所有代理人共用同一個本機模型伺服器（LM Studio） |
| 呼叫方式 | 直接呼叫 Web 前端使用的同一組 API：上傳 `POST /api/sessions/:id/files`、送訊息 `POST /api/messages/send`（帶 `attachmentIds`）、下載 `/api/sessions/:id/files` 與 `/api/sessions/:id/workspace` |

### 模擬的效力

- 兩套 Orchestrator **不共用任何資料目錄**，主機 B 的 Runner 只掛載主機 B 的上傳區與工作區。因此 A 的上傳檔要讓 B 讀到、B 的產出要回到 A，都必須走正式的 HTTP 路徑（跨主機上傳、產出下載與 SHA-256 驗證），與兩台實體主機的檔案隔離相同。
- 尚未涵蓋：真實網路延遲、防火牆、TLS／反向代理、主機時鐘差異、不同映像版本並存。兩套服務在同一個 Docker 上，模型憑證共用。

## 3. 測試案例與結果

結果欄：✅ 直接通過；🔧 測出缺陷，修正後通過（括號內為缺陷編號）。

### 3.1 基礎與認證

| ID | 情境 | 驗證重點 | 結果 |
|---|---|---|---|
| T01 | 健康檢查 | 兩台主機的 `/health`、`/api/runtime-policy`、`/a2a/agents`（標示遠端代理人） | ✅ |
| T02 | 認證 | 服務密鑰缺少或錯誤回 401；API 無 key 回 401；Runner 無密鑰回 401 | ✅ |

### 3.2 直接對話

| ID | 情境 | 驗證重點 | 結果 |
|---|---|---|---|
| T03 | 直接對話 `main` | 回覆正確；第二則訊息保有上下文；Run 紀錄為 `done` | ✅ |
| T04 | 直接對話本機 worker | 可正常對話 | ✅ |
| T10 | 直接對話遠端 worker | 上傳檔轉送到 B；續聊保有上下文；B 端 Session 歸屬正確 | ✅ |
| T22 | 遠端直接對話的工作區 | A 端可列出並下載 B 上產生的工作區檔案 | ✅ |
| T23 | 本機直接對話的工作區 | 可列出並下載 | ✅ |

### 3.3 本機委派

| ID | 情境 | 驗證重點 | 結果 |
|---|---|---|---|
| T05 | `main` 委派本機 worker，含上傳與產出 | worker 讀到附件；產出檔回到 `main` 的 Session 且可下載；child 為 `delegated`、`parentSessionId` 正確 | ✅ |
| T06 | 被委派者不能再委派 | delegated worker 沒有 `delegate_agent`、`delegate_parallel`、`list_agents`；兩台主機的索引都沒有下層委派 | ✅ |
| T12 | child 唯讀 | 以 child ID 送訊息回 403 | ✅ |
| T19 | 上傳後以自然語句要求委派讀附件 | 不提供 fileId，附件自動帶給 worker；呼叫端沒有自己讀檔 | 🔧（D9） |

### 3.4 跨主機委派

| ID | 情境 | 驗證重點 | 結果 |
|---|---|---|---|
| T09 | A 的 `main` 委派 B 的 worker | A 的上傳檔送到 B 且讀得到；B 的產出回到 A 可下載；B 端 child 的使用者與父 Session 正確 | ✅ |
| T11 | 反向：B 的 worker 委派 A 的 `main` | B 的 direct Session 可委派；被委派的 `main` 沒有委派工具；產出回到 B | ✅ |
| T20 | 跨主機自然語句讀附件 | 不提供 fileId，附件自動上傳到 B 並被讀取 | 🔧（D5） |
| T21 | 反向上傳與產出 | B 的上傳檔送到 A，`main` 產生的檔案回到 B 且內容正確 | 🔧（D5、D7、D13） |
| T24 | 反向讀檔 | `main` 第一次就讀到 A 端副本路徑並回報；附件在 A 只有一份副本 | 🔧（D6、D8、D10） |

### 3.5 平行委派

| ID | 情境 | 驗證重點 | 結果 |
|---|---|---|---|
| T08 | `delegate_parallel` | 同時派給本機 worker 與遠端 worker，兩個結果都回來 | ✅ |

### 3.6 檔案政策

| ID | 情境 | 驗證重點 | 結果 |
|---|---|---|---|
| T26 | 檔案類型 | `exe` 與改副檔名的 PE／ELF 回 415 `FILE_TYPE_BLOCKED`；`sh`、`py`、`ps1` 以 `text/plain` 保存；HTML／SVG 下載一律 `attachment`＋`nosniff`；跨主機上傳同樣先在本機檢查 | 🔧（D24、D27） |
| T27 | 產出檔未列入 artifacts | 父代理人的結果附 `[Not delivered]` 與檔名，不會默默遺失 | 🔧（D24） |

### 3.7 逾時、斷線與停止

| ID | 情境 | 驗證重點 | 結果 |
|---|---|---|---|
| T13 | 遠端直接對話逾時 | B 的 `runTimeoutMs=20s`：前台收到 `TIMEOUT`；同一 Session 可接續 | ✅ |
| T14 | 跨主機委派逾時 | B 的 `delegationTimeoutMs=20s`：`main` 收到 `TIMEOUT` 並轉告使用者；B 端工作被中止 | 🔧（D1） |
| T15 | 前台中途斷線 | Run 被停止，Session 不卡在忙碌，下一則訊息正常 | ✅ |
| T16 | 忙碌保護與主動停止 | 第二則訊息回 `SESSION_BUSY`；停止 API 可停止 Run | ✅ |
| T17 | 遠端 Runner 停機 | 前台收到 `TARGET_UNAVAILABLE`，訊息不含內部位址；恢復後可續聊 | 🔧（D2、D3） |
| T18 | 委派中途遠端 Orchestrator 被終止 | `main` 收到 `STREAM_INCOMPLETE` 並告知使用者 | 🔧（D1、D3） |
| T18b | 斷線後再委派 | 回覆的是新任務，不是續跑舊任務 | 🔧（D4） |

### 3.8 Session 生命週期與健康檢查

| ID | 情境 | 驗證重點 | 結果 |
|---|---|---|---|
| T25 | 刪除的跨主機串接 | 在 B 刪除 Session：A 端 child 的索引、Run 紀錄、附件副本一併刪除 | 🔧（D11） |
| T28 | 遠端停機時刪除 | 回 202 `SESSION_DELETE_PENDING`；整棵樹標記 `deleting` 並從列表消失；送訊息與上傳回 409；liveness 正確回答 | 🔧（D23） |
| T29 | 被委派端閒置清理 | `SESSION_MAX_AGE_DAYS=0`：父 Session 已刪除的 child 被移除；父 Session 仍在的 child 保留且可再委派 | 🔧（D21） |
| T28b | 刪除的背景重試 | B 恢復後約 10 分鐘內完成刪除 | 🔧（D23） |
| T30 | 儲存區失效 | 把 Session 目錄換成檔案：Runner 與 Orchestrator 的 `/health` 回 503 `STORAGE_UNAVAILABLE`，恢復後回 200 | 🔧（D25） |

### 3.9 模型容量與 subagent（2026-11-21 實機）

| 情境 | 結果 |
|---|---|
| 單則訊息超過 context | 180 ms 內回 `CONTEXT_EXCEEDED`，未寫入歷史，之後同一 Session 正常對話 |
| 3 個短對話並行 | 全部完成 |
| 3 個大內容對話並行 | 重試 3 次後失敗；屬模型伺服器容量設定，列為[上線前待辦](#7-上線前待辦) |
| worker 使用 `subagent` | 正常 |
| `main` 委派本機 worker | 正常 |

### 3.10 判定方式

- 每個案例逐項斷言，任一項失敗時結束碼非 0。
- 自然語句案例（T19、T20、T21、T24）要求「呼叫端沒有自己呼叫 `read_shared_file`」，避免呼叫端自行讀檔掩蓋委派失敗。
- 每輪之後以稽核腳本核對兩台主機的 Session 索引、Run 紀錄與 Runner 目錄是否一致、沒有 `.tmp` 或停在 `deleting` 的紀錄。
- 模型偶爾不遵守「一定要委派」而自行完成，屬模型遵循度，不是平台缺陷；提示加上明確指示後通過。

## 4. 測出並已修正的缺陷

### 4.1 傳輸與錯誤處理

| ID | 問題 | 修正 |
|---|---|---|
| D1 | 連線錯誤碼藏在 `error.cause.code`，被歸成一般失敗 | 同時檢查 `cause.code`，正確分類為 `TARGET_UNAVAILABLE`／`STREAM_INCOMPLETE` |
| D2 | 目標停機時 Docker port proxy 先接受再重置連線，被誤判為串流中斷 | 收到回應標頭前的失敗一律為 `TARGET_UNAVAILABLE`，不送多餘的停止 |
| D3 | 前台錯誤訊息含內部位址或原始例外 | 常見錯誤回固定中文訊息，原始錯誤只寫入 log |
| D33 | 模型自動重試前的中間錯誤被當成最終失敗 | 只以最後結果判定；重試過程以 `model_retry` 事件顯示「模型重試 N/M」 |
| D34 | 模型錯誤結束的回合仍被補一個隱藏回合，增加負載並重置重試計數 | 錯誤或中止結束時不補回合 |

### 4.2 委派行為

| ID | 問題 | 修正 |
|---|---|---|
| D4 | 中斷後重試時，child 續跑上一個未完成任務 | 委派提示註明新任務取代舊任務；只有狀態的回報轉成可讀文字 |
| D8 | 被委派者的最終結果寫在 `delegate_status` 摘要，呼叫端只拿到過程文字 | 成功時一律附上摘要 |
| D13 | 模型把 `artifacts` 寫進 summary 文字，檔案被默默丟掉 | 偵測到工具呼叫標記時退回，請模型重送 |

### 4.3 檔案

| ID | 問題 | 修正 |
|---|---|---|
| D5 | Windows 上產生反斜線路徑，代理人讀不到 `/shared` 檔案 | 統一以 POSIX 路徑產生，並修正既有紀錄 |
| D6 | 跨主機時任務文字仍寫來源主機的路徑 | 轉送前替換成目標主機副本的路徑 |
| D7 | 產出檔未列入 artifacts 或填絕對路徑，檔案回不來 | 協定要求列入；送出時把工作區內絕對路徑轉成相對路徑並驗證 |
| D9 | 模型把 `/shared` 路徑當 fileId 傳入 | 也接受 `/shared` 路徑並對應回 fileId，權限不變 |
| D10 | 同一附件被交付兩次 | 依解析後的 fileId 去重 |
| D24 | 沒有實際的檔案類型檢查；漏列的產出檔靜默留在目標端 | 新增共用檔案政策（MIME 由伺服器決定、封鎖執行檔）；比對工作區並以 `[Not delivered]` 告知 |
| D27 | 轉發下載缺少 `Content-Disposition`，HTML／SVG 可能在瀏覽器內顯示 | 一律補上 `attachment` 與 `nosniff` |
| D31 | subagent 除錯檔累積在工作區，干擾未交付檢查 | 受管 subagent 固定 `artifacts:false`，隱藏並定期清除 |

### 4.4 Session、Run 與清理

| ID | 問題 | 修正 |
|---|---|---|
| D11 | Session 刪除後 Run 紀錄與委派副本殘留 | 隨 Session 刪除；啟動時清除孤兒；副本標記 `sessionBound` |
| D12 | 建立逾時後 Runner 仍完成建立，留下無人管理的 Session | 不確定時補送刪除；刪除過的 ID 10 分鐘內拒絕重建（`SESSION_DELETED`） |
| D16 | 直接對話的 Run 紀錄停在 `running` | 收到結果或確認停止時寫入終態 |
| D18 | 過期清理程式從未執行；跨主機 child 無人清理 | Session 保留到使用者刪除；父在他處的 child 閒置逾期才進入清理 |
| D19 | 重啟或斷線留下的 Run 永遠 `running` | 背景收斂：查詢目標後寫入實際結果，不推定 |
| D20 | Run 查詢依時機回不同詞彙 | 統一為 `running`、`cancelling`、`done`、`error`＋`errorCode` |
| D21 | 閒置清理只看時間，父 Session 仍在也會刪 child | 先問來源主機，明確回答不存在才刪 |
| D22 | 前台把 `INTERRUPTED` 顯示為「已結束」 | 依錯誤碼分流顯示（已停止／未送達／未確認／失敗） |
| D23 | 跨主機刪除部分失敗後留下半刪狀態 | 兩階段刪除：先標記 `deleting` 並隱藏，背景重試直到完成，回 202 |
| D26 | 來源主機剛啟動時 liveness 誤答不存在 | 索引未載入時回 503，呼叫端保留 child |

### 4.5 設定、健康檢查與其他

| ID | 問題 | 修正 |
|---|---|---|
| D14 | 對話分析向 Runner 取對話未帶服務認證，靜默失敗 | 帶認證；暫存 Session 失敗也一定刪除 |
| D15 | 部分逾時寫死，不受 `runtime-policy.json` 控管 | 改用集中政策 |
| D17 | 單元測試錯誤寫進正式 log | 測試時 log 導到暫存目錄 |
| D25 | `/health` 不檢查儲存區 | 實際寫入探測，失敗回 503 `STORAGE_UNAVAILABLE` |

### 4.6 模型容量

| ID | 問題 | 修正 |
|---|---|---|
| D28 | 代理人宣告的 context 大於伺服器實際載入值，長對話直接超窗 | 有效 context 取兩者較小值 |
| D29 | 多對話共用模型容量時錯誤未重試 | 隨機延遲後交給內建重試 |
| D30 | 部分代理人的 subagent 找不到模型 | 自動產生子程序的模型設定 |
| D32 | 單則超大訊息寫入歷史後讓 Session 永久損壞 | 送出前檢查，放不下回 `CONTEXT_EXCEEDED`；最終超窗時回捲 |
| D35 | 單則上限低估工具定義的固定開銷（約 11K tokens） | 估算納入工具 schema |

## 5. 自動化測試涵蓋範圍

| 測試檔 | 涵蓋 |
|---|---|
| `test/execution-policy.test.mjs` | 兩端錯誤碼一致；轉發下載補 `attachment`（D27） |
| `test/delegation-transport.test.mjs` | 連線重置判為 `TARGET_UNAVAILABLE` 且不洩漏位址 |
| `test/delegation-artifacts.test.mjs` | 路徑改寫與去重（D5、D6、D9、D10）；`sessionBound` 副本（D11）；liveness 503（D26）；執行檔封鎖（D24） |
| `test/delegation-session.test.mjs` | 孤兒清除與補送刪除（D11、D12）；對話分析認證（D14）；Run 終態與收斂（D16、D19、D20）；閒置清理與兩階段刪除（D18、D21、D23） |
| `container/runner/test/prompt-lifecycle.test.mjs` | 刪除後重建回 409（D12）；`/health` 503（D25）；subagent 除錯檔（D31） |
| `container/runner/test/delegate-status.test.mjs` | artifacts 路徑正規化與拒絕（D7）；工具標記退回（D13） |
| `container/runner/test/delegate-parallel.test.mjs` | 成功摘要（D8）；`[Not delivered]`（D24）；重試進度（D33） |
| `container/runner/test/model-capacity.test.mjs` | 有效容量（D28）；共用容量重試（D29） |
| `container/runner/test/subagent-runtime.test.mjs` | 子程序模型設定（D30，需 Linux） |
| `container/runner/test/context-guard.test.mjs` | 單則上限、回捲、重試成功判定、固定開銷（D32 至 D35） |

`test/e2e` 需要實際模型與兩套服務，不在 `npm test` 範圍內。

## 6. 資料生命週期與已知限制

### 6.1 資料何時刪除

| 資料 | 位置 | 刪除時機 |
|---|---|---|
| Session 索引 | `data/sessions/sessions.json` | 使用者刪除（連同子樹，跨主機串接）；父在其他主機的 child 閒置逾期且來源確認父已不存在 |
| Orchestrator Run 紀錄 | `data/sessions/runs/<sessionId>/` | 隨 Session 刪除；啟動時清除孤兒與 `.tmp` |
| Runner Session 與 Run 紀錄 | 容器內 `/sessions/<sessionId>/` | 隨 Runner Session 刪除 |
| 使用者上傳檔 | `data/workspace/uploads/<使用者>/` | 只由使用者刪除 |
| 委派副本（`sessionBound`） | 同上 | 沒有任何 Session 可存取時刪除 |

### 6.2 已知限制

- 遠端主機永久下線時，依賴它的刪除會一直停在 `deleting` 並背景重試（最長每 60 分鐘一次）；目前沒有管理者強制刪除功能，主機下線前應先刪除相關 Session。
- 產出檔只交付 `delegate_status.artifacts`；漏列時只提示，需再委派一次要求列入。
- 被回滾的回合仍留在 JSONL 歷史檔中。
- 外部用戶端可直接使用同一個模型伺服器而耗盡容量，平台無法控制。
- Orchestrator 與 Runner 的 log 沒有保留期限，建議以 logrotate 或排程清理。
- 尚未做長時間與高併發壓力測試。
- 瀏覽器畫面未做完整自動化操作，建議上線前人工點擊檔案卡下載確認一次。

### 6.3 環境問題

| ID | 現象 | 說明 |
|---|---|---|
| E1 | 測試期間某代理人的 Session 目錄被刪除，建立 Session 回 500，但健康檢查仍回 healthy | 已由 D25 修正，T30 驗證 |
| E2 | 前端開發伺服器反覆印出 `[vite] http proxy error: /health` 與 `ECONNREFUSED` | 表示當下 Orchestrator 沒在監聽（未啟動或重載中），前端每 5 秒輪詢所致，屬預期。已調整 `vite.config.ts`：同一錯誤 30 秒內只印一行摘要，目標改為 `127.0.0.1:9000` |

## 7. 上線前待辦

| # | 項目 | 原因 | 完成條件 |
|---|---|---|---|
| 1 | 調整模型伺服器容量並重測多對話並行 | 目前載入 32768、parallel 2，兩槽共用容量；大內容並行在重試 3 次後失敗 | 依 `載入的 context ≥ parallel × 單一對話峰值` 設定（例如 parallel 2 載入 65536 以上），重跑 3 個大內容對話並行全部成功，並重跑單則超窗與 subagent 檢查。背景見 [COMPACTION.md](../../COMPACTION.md#多對話並行共用-kv-cache) |
| 2 | 兩台實體主機的跨主機驗收 | 目前只在同一台機器模擬 | 兩台主機使用相同版本映像、相同 `A2A_SHARED_SECRET`、啟用 NTP；至少重跑 T09、T11、T14、T17、T21，以及上傳與產出檔雙向交付（T20、T24） |

## 8. 如何重跑測試

### 8.1 前置條件

- 主機 A 的 Orchestrator 在 `:9000`，`main` 與本機 worker 已啟動，模型伺服器可連線。
- 選定兩個 worker 代理人 ID：

| 環境變數 | 用途 |
|---|---|
| `E2E_LOCAL_WORKER` | 主機 A 上的本機 worker |
| `E2E_REMOTE_WORKER` | 放到模擬主機 B 的 worker |
| `NODEB_DIR` | 主機 B 的工作目錄，預設 `%TEMP%\pi-e2e-nodeb` |
| `NODEB_RUNNER_CONTAINER` | 主機 B 的 Runner 容器名稱，預設 `agent-nodeb-worker` |
| `NODE_A_URL` / `NODE_B_URL` | 預設 `http://localhost:9000` / `http://localhost:9001` |
| `NODE_A_API_KEY` | 預設讀取專案 `.env` 的 `API_KEY` |
| `A2A_SECRET` | 服務密鑰 |

- 測試期間，主機 A 的 `agents/<遠端 worker>/agent.json` 需設 `remoteOrchestrator: http://localhost:9001`，測試結束後還原。

### 8.2 啟動模擬主機 B

```powershell
cd pi-orchestration
$env:E2E_LOCAL_WORKER = '<本機 worker ID>'
$env:E2E_REMOTE_WORKER = '<遠端 worker ID>'
$B = (node test/e2e/nodeb-setup.mjs).Trim()
$secret = ([string](docker exec agent-main printenv A2A_SHARED_SECRET)).Trim()
$W = $env:E2E_REMOTE_WORKER

# 主機 B 的 Runner（獨立工作區與上傳區）
docker run -d --name agent-nodeb-worker -p 10108:9999 `
  -e AGENT_ID=$W -e PORT=9999 -e ORCHESTRATOR_URL=http://host.docker.internal:9001 -e "A2A_SHARED_SECRET=$secret" `
  -e AGENT_DIR=/agent-config -e WORKSPACE_DIR=/workspace -e SESSIONS_DIR=/sessions -e RUNNER_LOGS_DIR=/logs/agents/$W `
  -v "$B\agents\${W}:/agent-config" -v "$B\data\workspace\agents\${W}:/workspace" -v "$B\data\sessions\agents\${W}:/sessions" `
  -v "$B\data\workspace\uploads:/shared" -v "$B\logs\agents:/logs/agents" -v "$env:USERPROFILE/.pi/agent:/home/node/.pi/agent" `
  agent-base:latest

# 主機 B 的 Orchestrator（另開視窗；DB_HOST 留空以停用排程）
$env:PORT='9001'; $env:ORCHESTRATOR_BASE_URL='http://localhost:9001'; $env:API_KEY='nodeb-test-key'
$env:JWT_SECRET='nodeb-jwt-test'; $env:A2A_SHARED_SECRET=$secret; $env:DB_HOST=''
cd $B; node --import tsx/esm src/index.ts
```

### 8.3 執行案例

```powershell
$env:A2A_SECRET = $secret
node test/e2e/cases.mjs T01 T02 T03 T05 T09 T11 T19 T20 T21 T22 T23 T24 T25
```

- 案例之間的狀態存在 `%TEMP%\pi-e2e-state.json`：T06、T12 需要 T05；T13、T17 需要 T10；T18b 需要 T18；T25 需要 T24。
- T13、T14 會暫時改寫主機 B 的 `runtime-policy.json`，結束後還原。
- T18 需設 `$env:NODEB_PID` 為主機 B Orchestrator（`:9001`）的 process id。

生命週期案例的順序：

1. `$env:NODEB_PID=(Get-NetTCPConnection -State Listen -LocalPort 9001).OwningProcess`，執行 `T28`（會自行停掉主機 B）。
2. 以相同環境變數加 `$env:SESSION_MAX_AGE_DAYS='0'` 重啟主機 B，執行 `T29`。
3. 執行 `T28b`（等待主機 A 的背景重試，最長約 12 分鐘）。
4. 以一般設定重啟主機 B。

`T30` 會暫時啟動 Runner 容器 `agent-health-probe`（`:10199`）與 Orchestrator（`:9002`），結束時自行移除。

### 8.4 清理

順序很重要，先刪資料再移除主機 B，否則 A 的刪除會停在 `deleting`：

1. 在主機 B 刪除 B 的 Session（會串接刪除 A 上的 child）。
2. 在主機 A 刪除測試使用者的 Session。
3. 以 `DELETE /api/files/:id` 刪除測試上傳檔（上傳檔不隨 Session 刪除）。
4. 停止主機 B，移除容器與目錄：

```powershell
docker rm -f agent-nodeb-worker
cmd /c rmdir "$env:TEMP\pi-e2e-nodeb\node_modules"   # 先移除 junction，避免刪到真正的 node_modules
Remove-Item -Recurse "$env:TEMP\pi-e2e-nodeb"
```

5. 還原主機 A 的 `agents/<遠端 worker>/agent.json`。

注意：`nodeb-setup.mjs` 以無 BOM 的 UTF-8 寫入 `agent.json`。若改用 PowerShell 5 的 `Set-Content`，檔案會帶 BOM，Runner 會解析失敗。
