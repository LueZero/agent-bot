# 串流介面與呈現層

這篇說明 Agent 的回覆怎麼即時顯示在畫面上：後端送出哪些串流事件、前端怎麼處理，以及斷線與停止的處理。適合開發或維護 Web 介面的人。

教材 UI 的比較與後續量測見 [13-terminal-ui.md](13-terminal-ui.md)；本篇保存平台 Web 事件與實作位置。

## 本篇重點

- 後端（本 repo）以 SSE 送出串流事件；Web 前端（`web`）逐一處理並顯示文字、思考、工具、壓縮、模型重試與最終結果。
- 產品入口名稱為 Agent Bot；平台導覽整合至工作區的功能選單，沿用會員權限。設定彈窗保留原版分區，接上既有顯示／輸入偏好及模型、技能資訊；套件與 MCP 管理入口尚未開放，不新增後端執行能力。
- 代理人選擇、對話分析與有權限者的排程入口接在聊天上方「工具」之後；手機版位於同一工具列的「更多」區。委派子對話上方提供跨代理人返回父對話，維持唯讀。
- 上方摘要與統計彈窗共用累計用量，完整計入快取讀取與寫入；Context 另依實際回報顯示。
- 串流結束後由前端查詢 Run 的最終狀態；停止或斷線尚未確認時保留執行鎖，避免重複送出。
- 受管 Session v1 direct 支援持久事件與 `Last-Event-ID` 續接；本機 direct 維持原有斷線取消語義。一般 A2A Card 不需回報模型或提供重播，也能直聊。

## pi 框架提供什麼

- `AgentSession` 的事件：文字與思考的開始／增量／結束、工具開始／進度／結束、壓縮、自動重試等。
- 平台把 AgentSession 事件轉成 SSE 給 Web 前端。

## 本平台怎麼用

### 後端事件（SSE）

Runner `/prompt/stream` 送出、Orchestrator 轉送的主要事件：

| 事件 | 意義 |
|---|---|
| `session_start` | 串流開始 |
| `text_start`／`text_delta`／`text_end` | 回覆文字 |
| `thinking_start`／`thinking_delta`／`thinking_end` | 模型思考內容 |
| `tool_start`／`tool_progress`／`tool_end` | 工具呼叫與進度（包含委派子 Agent 的進度） |
| `compaction_start`／`compaction_end` | 對話壓縮 |
| `model_retry`／`model_retry_end` | 模型暫時失敗、退避重試 |
| `done` | 正常結束（可能帶 `paused` 與後續指示） |
| `error` | 失敗，帶錯誤碼 |

一般 A2A Card 的聊天不需要 Pi 事件。中央入口將其結果轉為 `session_start`、`text_delta`、`done` 或 `error`；不虛構思考、工具、模型或壓縮事件。畫面保留本人的聊天歷史。

### 前端工作區（`web`）

`/chat` 直接整合 agegr/pi-web v0.20.0 的 AppShell、對話清單、聊天輸入、工具過程、檔案樹與右側預覽，不需要啟動上游 Next.js 後端。平台登入、其他功能頁及外掛由共用導覽進入。模型、工具及技能沿用平台 Agent 配置；分支、編輯重送、複製對話及側邊對話停用。

`src/components/bot/pi-chat/transport.ts` 只轉接匯入元件的內部請求；`runtime.ts` 使用既有 `src/lib/message-stream.ts` 與入口 API 執行 Prompt、壓縮、停止及補充訊息。原版 UI 的複合識別碼只區分代理人與 Session，後端 Session ID、Run ID、JSONL 與 A2A 委派協定保持原樣。

分析、排程與設定共用 body portal 對話框，顯示在聊天浮層前方，內容獨立捲動。分析進度及錯誤留在分析視窗內；關閉後重開會顯示同一請求，結果與公開操作綁定原分析對話。排程清單、建立表單與執行記錄在同一視窗切換，沿用既有權限及排程 API。

- 每次 Prompt 使用一個 Run ID；切換對話不停止它，返回時訂閱同一 Run。串流結束、斷線及停止都查詢 `GET /api/sessions/:id/runs/:runId` 確認結果。
- 本機 Runner 在受理前拒絕附件時直接回 HTTP 錯誤，不建立串流、不重建 Session 或重送。已保存的 Run 查詢回 404 時，前端再核對本人同一 Session 與代理人的 runtime：確認閒置才解除舊紀錄，若已有不同 Run 則改觀察它，不自動停止它。無法確認時保留紀錄並退避重查；缺少紀錄本身不代表成功或已取消。
- 宣告可重播的入口串流由 `message-stream.ts` 以相同 Run、payload 與 `Last-Event-ID` 最多續接三次，依序號去重；不因此向普通 Card 重送工作。重新載入時查詢中央 Run，不重送 Prompt，也不補造已遺失的增量。
- 文字、思考、工具、壓縮與模型重試轉成原版 UI 事件；A2A 的 `tool_progress` 顯示委派進度。子 Session 上方提供返回父對話；直接開啟子對話也會從本人全部對話核對父 Session 與代理人，切換至父對話所屬工作區。目標不存在或不可存取時顯示原因，不建立替代 Session。子對話不提供輸入框。
- 貼上圖片與上傳檔案先寫入本人共用目錄，再送入口回傳的 `fileRef`。圖片與 `file-card` 的圖片預覽留在聊天內，HTML、文件及網站在右側開啟。
- 使用者檔案先經 JWT 授權取得內容或 Blob URL；外部網站的隔離 iframe 不會收到會員 Token，也不會取得平台同源權限。禁止嵌入的網站可另開分頁。
- UI 的 `/workspace` 對應本人的 SMB 根目錄。`@` 使用本人檔案索引，`#` 可引用本人其他對話，每則最多三個引用，各取最多 12,000 字元。
- 對話名稱、預覽、釘選、封存與已讀狀態由 `/api/workspace/ui` 依使用者與代理人保存；UI 封存不改變 Agent Session。刪除會清除父子對話在各 UI 索引的名稱、預覽、旗標與已讀紀錄；空索引移除，其他有效對話及專案設定保留。啟動、每小時維護和 UI 讀寫會清理不存在對話的資料；延遲寫入重新驗證存活狀態，與清理共用序列佇列。202 表示部分資料清理仍待確認。
- 草稿、偏好與歷史快取的瀏覽器儲存及記憶體依使用者隔離。檔案樹透過目錄列舉與移動 API 保留空目錄並檢查使用者路徑。
- 執行狀態由 `/api/sessions/:id/runtime?agentId=...` 查詢，列表以 `/api/sessions/runtime` 批次取得。Runner 可回報實際執行鎖、模型與工具；一般 Card 的 idle／running 則來自中央 Run 紀錄。即使 `loaded:false` 且 `model:null`，只要 `controls.prompt` 為真仍可傳送。停止、引導、後續訊息與壓縮只在 `controls` 明確允許時提供。
- 執行中補充使用原有 steer／follow-up，只顯示目前程序接收且仍在 SDK 等待的使用者訊息，排除內部驗證／預算提示。受理不代表已執行；不提供佇列撤回或全域順序。未知／取消中維持忙碌並提示等待確認。
- 上游供應商／MCP／套件安裝、終端機與 Git 工作樹管理不在此部署開放。

### 用量投影

`usage.ts` 將入口 stats 轉為原版統計格式，供上方摘要與統計彈窗共用。Token 總數包含輸入、輸出、快取讀取與快取寫入，費用採用已回報值；不推估計費或執行時間。

歷史載入使用 `GET /api/sessions/:id/stats?agentId=...&live=0` 取得已保存用量。direct 使用 Session 索引，委派 child 加總同一使用者、代理人及 Session 的 Run 用量；父對話與 child 分開呈現。即時狀態查詢只有在本機 Runner 已載入且支援唯讀觀察時才取得目前 Context；遠端 direct 可使用已保存的 Context。未知時不以累計用量推算百分比，也不為了顯示統計而還原 Session。

WebSocket `/api/ws` 只顯示連線狀態。前端來源、MIT 授權、固定版本匯入與驗證方式記錄於 `web/src/components/bot/pi-chat/README.md`。DOM 測試載入真實 AppShell 與平台 ChatPage 並模擬 HTTP；畫面以獨立 Chrome 檢查桌面及手機尺寸。這些檢查不代表真實模型或兩台實機的 SMB 已驗收，部署驗證範圍見[架構](../ARCHITECTURE.md#檔案-api-與部署)。

程式位置：[Runner 串流](../../container/runner/src/routes/prompt.routes.ts)、[協調者入口](../../src/index.ts)、[工作區顯示資料](../../src/workspace/ui-store.ts)；前端在 `web` 目錄 的 `src/pages/bot/ChatPage.tsx` 與 `src/components/bot/pi-chat/`。

## 相關文件

- [Agent 迴圈](05-agent-loop.md)：事件從哪裡來
- [輸入與互動](14-input-interaction.md)：使用者操作
- [ARCHITECTURE.md](../ARCHITECTURE.md)：整體資料流
