# 獨立即時語音服務

獨立的即時語音服務；代理人角色及技能由部署者配置，模型呼叫透過 Adapter。音訊預設不保存，上游可能有不同的資料保存政策。

```text
聊天室 ⇄ Orchestrator ⇄ voice ⇄ 即時模型
              ⇅ 工具呼叫
        目前聊天室代理人
```

聊天 Session、本機及遠端代理人路徑與安全限制見[平台即時語音架構](../orchestration/docs/ARCHITECTURE.md#即時語音代理人)。

## 啟動與配置

```powershell
npm ci
npm run build
Copy-Item .env.example .env
# 在 .env 或 Secret 管理系統中填入部署配置
node --env-file=.env .\dist\index.js
```

`.env` 不納入版本庫。也可不建立檔案，直接以程序環境變數注入配置後執行 `npm start`。不要將真實端點、模型、憑證或部署單位資訊提交至版本庫。

啟動後，請以實際設定的 `VOICE_PORT` 查詢 `GET /health`。使用 ADK 時會在開始監聽前載入，冷啟動時建議給健康檢查至少 60 秒的重試時間。`/health` 成功只表示本機語音服務已啟動，不代表上游模型或 Orchestrator 已連通。

| 變數 | 說明 |
|---|---|
| `VOICE_HOST`、`VOICE_PORT` | 服務監聽位址與連接埠，預設 `127.0.0.1:9100` |
| `VOICE_SERVICE_SECRET` | 至少 32 bytes，與 Orchestrator 使用相同的獨立服務密鑰 |
| `VOICE_ADAPTER` | 目前為 `realtime-events`；其他協定須新增 Adapter |
| `VOICE_RUNTIME` | `native`（預設）或 `adk`；ADK 僅支援 `auto-live`、`server-vad` |
| `VOICE_PROFILE` | `auto-live`、`server-vad`、`auto-commit` 或 `explicit-create`；依上游協定設定 |
| `VOICE_AGENT_TOOL_ENABLED` | `true` 啟用平台代理人工具；預設 `false`，Orchestrator 也需設定為 `true` |
| `VOICE_AGENT_DIR` | 語音代理人配置目錄；預設本專案 `agent` |
| `VOICE_DIAGNOSTICS` | 設為 `true` 記錄回合事件、時間與音訊長度；不記錄音訊、逐字稿或憑證，預設關閉 |
| `VOICE_UPSTREAM_URL` | 上游 `wss` 端點，不含認證、查詢參數或片段；模型 ID 由 Adapter 加入 |
| `VOICE_MODEL_ID`、`VOICE_API_KEY` | 上游模型與憑證，由部署環境提供 |
| `VOICE_OUTPUT_FORMAT` | `pcm16le`；是格式確認而非轉碼，部署前確認上游確實回傳單聲道 24 kHz、16-bit little-endian PCM |
| `VOICE_DISPLAY_NAME` | 顯示給使用者的實際服務名稱 |
| `VOICE_DATA_LOCATION` | `local`（語音代理人所在主機）或 `external`（該主機以外），在發話前顯示；由部署者確認，並非自動偵測或資料保存保證 |

`VOICE_PROFILE` 必須依部署端點的事件契約設定，不能只更換模型 ID：

| Profile | 發話回合 | 工具宣告與結果續答 |
|---|---|---|
| `auto-live` | 客戶端偵測約 600 毫秒無聲後送 `commit` | 函式欄位置於工具物件；結果送回後由上游續答 |
| `server-vad` | 等待設定確認後持續送音訊；上游自動提交並產生回覆 | 函式欄位置於 `function` 內；結果送回後在適當時機送 `response.create` |
| `auto-commit` | 提交後由上游開始回覆 | 不支援工具；插話後等待舊回覆終態 |
| `explicit-create` | 等待提交確認後送 `response.create` | 不支援工具；插話後等待舊回覆終態 |

Live profile 以回覆識別過濾插話後的舊音訊。`auto-live` 僅在插話或工具等待時容忍已觀察到的額外空 `completed` 終態。輸入為單聲道 16 kHz PCM，輸出為單聲道 24 kHz PCM；實際音訊與事件契約仍需驗證。

`VOICE_RUNTIME=adk` 使用 Node ADK 的實驗性 `runLive`，每條連線建立獨立的記憶體會話與工具執行狀態；啟動服務時預先載入 ADK，且關閉訊息內容遙測，不允許以 `ADK_TELEMETRY_IGNORE_RUN_CONFIG` 覆蓋。[ADK 官方快速入門](https://adk.dev/get-started/typescript/)目前要求 Node 24.13 以上及 npm 11.8 以上；本機 Node 22 已完成測試，但正式部署應確認官方版本與相容性。

## 角色、技能與工具

每次開啟語音時讀取 [`agent/AGENTS.md`](agent/AGENTS.md) 及 `agent/skills/<名稱>/SKILL.md`。Live profile 可使用技能：Skill 的 YAML frontmatter 需含 `name`、`description`，名稱須與資料夾一致；模型以 `load_skill` 載入，再以 `read_skill_reference` 讀取該 Skill `references/` 內的文字參考。部署者管理角色與技能，不執行技能腳本或任意主機程式；修改在新連線生效，無效或讀取失敗會報錯。

預設角色指令以英文要求使用繁體中文及台灣國語；模型可能仍會切換，上游未回顯指令時，`session.updated` 不能單獨證明指令已生效。升級前須將舊 `VOICE_INSTRUCTIONS` 中需保留的指令搬入部署使用的 `AGENTS.md`，並移除該變數；仍設定時服務會明確拒絕啟動。

啟用代理人工具後，角色指令引導一般問題、任務及追問交給目前聊天室選定的 direct Session；語音操作或明確詢問語音代理人本身時可直接回答。模型提供的工具參數可能不是逐字稿，未經工具呼叫的語音對話也不會自動寫入聊天歷史。

角色指令不能保證每一輪都呼叫工具；畫面顯示「尚未呼叫所選代理人」時，不應將語音回覆視為該代理人的答案。代理人因政策暫停時，入口在同一語音連線收到新回合前拒絕續跑；語音模型仍可能誤判，不取代高風險操作授權。

若任務已送達但目前代理人的模型服務回報錯誤，語音介面會顯示失敗並重新讀取對話；請檢查該代理人的模型服務設定及服務狀態。語音模型與聊天室代理人的模型服務是不同連線，語音可用不代表聊天室模型可用。

語音服務不再建立舊語音委派 Session；所選代理人仍可依平台規則使用 A2A，既有語音委派歷史保留。升級前須移除舊 `VOICE_TOOL_MODE`，否則服務會明確拒絕啟動。插話不會自動取消已派出的任務。

## 擴充供應商

目前 [`src/providers/provider.ts`](src/providers/provider.ts) 定義語音事件介面與工廠，唯一實作的 Adapter 是 `realtime-events`；它不是動態外掛，也不保證其他供應商相容。若新端點完整符合現有事件、認證與音訊契約，可配置後驗證；否則需要：

1. 實作 `VoiceProvider`，將音訊、回合、插話、工具呼叫／結果及錯誤轉換為共用事件；在工廠及 [`src/config.ts`](src/config.ts) 註冊並驗證 Adapter。
2. 依供應商實作認證、連線及音訊格式轉換。現有 Adapter 使用 Bearer 認證、模型查詢參數及固定 PCM 格式；其他格式不能只更換位址。
3. 以模擬及實際上游測試連線、連續發話、插話、工具及斷線；不支援的能力需明確停用或報錯。

[`src/agent/tools.ts`](src/agent/tools.ts) 定義工具，Adapter 負責轉換供應商的工具格式與續答時序。部署端點、模型和憑證由環境提供，不寫入程式或範例。

## 部署與驗收

Orchestrator 需另設定 `VOICE_SERVICE_URL`、相同的 `VOICE_SERVICE_SECRET` 及 `VOICE_ALLOWED_ORIGINS`；升級前須移除舊 `VOICE_A2A_ENABLED` 與 `VOICE_A2A_ALLOWED_TARGETS`。同主機可使用 loopback 的 `ws`；跨主機或容器網路應以可信任的 TLS 端點提供 `wss`。瀏覽器需安全來源及麥克風權限。

```powershell
npm test
```

本機模擬測試涵蓋四種 profile、插話、native／ADK Skill 載入、本機及遠端 Session 任務。已使用合成國語、臨時測試入口及已配置上游與本機 Main 測試兩輪記憶及追問：兩次工具呼叫使用同一個隔離測試 Session，第二輪正確取得前文；測試入口模擬使用者驗證，未經實際登入入口與瀏覽器。`server-vad` 另以合成語音及模擬代理人結果測試上游工具續答；實際登入入口、真實遠端主機、其他供應商及實際麥克風／揚聲器仍需驗收。
