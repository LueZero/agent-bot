# 模型 API、串流與逾時

這篇說明 Runner 怎麼連到模型（雲端或地端）、串流怎麼監控、逾時與重試由哪裡控制。適合要接新模型、調整逾時或排查「模型沒回應」問題的人。

## 本篇重點

- 多 Provider、地端 `baseUrl`、SSE 串流、取消、用量回報、壓縮、集中式逾時政策與有限次重試都已實作。
- 所有逾時集中在 [`agents/runtime-policy.json`](../../agents/runtime-policy.json)，不要在 `agent.json` 或其他地方另設。

## 教材對照

[教材第 04 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch04-api-layer.md)：教材比較 Provider 封裝、串流看門狗及穩定提示前綴。本平台採 Pi ModelRuntime／Provider，外加期限、閒置監控與有限重試；沒有據此完成跨 Provider 的統一 Prompt Cache 策略。

## pi 框架提供什麼

- `ModelRuntime`：管理 Provider 登入、模型定義與請求認證。
- 相容 OpenAI 的 completion 模型，可指定 `baseUrl` 連地端伺服器。
- `SettingsManager`：模型請求逾時與重試次數。
- 事件：`before_provider_request`、訊息更新、工具、壓縮、用量等，平台可訂閱。

## 本平台怎麼用

### 模型設定

- `agent.json` 定義 `provider`、`model`、`baseUrl`、`apiKey`、`contextWindow`、`maxTokens`、`temperature`、`topP`。
- [`model-loader.ts`](../../container/runner/src/model-loader.ts) 從 `ModelRuntime.getModel()` 選取模型；有 `baseUrl` 時先在該 runtime 註冊相容 OpenAI 的 provider。
- 地端模型的有效 context 取 `agent.json` 宣告值與模型伺服器實際載入值的較小者（細節見 [模型容量](17-performance.md)）。

### 逾時政策（`agents/runtime-policy.json`）

參數與預設值集中在[設定手冊](../AGENT.md#集中管理執行政策)。

- Orchestrator 與 Runner 共用同一套 schema 驗證；每個 Run 保存當時的政策版本。
- 跨主機時，每個欄位取兩邊較嚴格的值（期限與重試次數取較小、退避延遲取較大），只能縮限、不能放寬。
- 首次取不到政策時拒絕工作；之後失聯只使用已驗證過的快取。
- 參數及管理流程見 [執行政策與逾時](../ARCHITECTURE.md#執行政策與逾時)；現行設定值以 `agents/runtime-policy.json` 為準。

### 串流監控與重試

- 每次 `before_provider_request` 啟動閒置監控；收到有效的訊息更新就重設。訊息結束、工具執行、壓縮期間停止監控。SSE 心跳不算模型活動。
- 模型暫時性錯誤由 pi 重試（最多 `modelMaxRetries` 次，指數退避）；Provider 內層重試關閉，避免次數相乘。
- 重試時送出 `model_retry` 事件，前端顯示「模型重試 N/M」。
- 委派遇到目標忙碌或傳輸結果不明時，不自動重送，避免重複副作用。
- 同步 prompt、SSE prompt、自動與手動壓縮共用同一套期限與監控。

### Run 結果與計量

- Pi 1.8 的 `agent_end` 可在同一個 Prompt 出現多次；Runner 等 `prompt()` 結束並保存 Run 結果，不以單次事件或 Token 數判定成功。Runner 仍會區分模型錯誤及沒有可顯示回覆。
- Prompt Run 用量累加 `message_end` 的模型及工具結果用量、壓縮結果及 SDK 獨立用量事件，不重複讀取 `agent_end` 的訊息快照。此計量不是目前 Context 大小，也未改動既有本機 Session 的歷史用量儲存規則。
- 本機 Run 的 `STOP_UNCONFIRMED` 只代表串流收束但取消尚未確認；不將它持久化成最終失敗，後續以同一 Run ID 向 Runner 核對。

### 除錯紀錄

- `RUNNER_LOG_FULL_PROVIDER_REQUESTS=1` 記錄已遮罩敏感鍵的模型請求 payload，詳見[日誌管理](../ARCHITECTURE.md#日誌管理)。

## 後續改善與驗收

- 量測各 Provider 的 cacheRead／cacheWrite、首字延遲及重試成本，才決定提示前綴與快取配置。
- 繼續驗收串流停滯、工具期間暫停監控與取消；未知執行結果不得用重送掩蓋。

## 相關文件

- [Agent Loop](05-agent-loop.md)：Run 的終止與壓縮
- [效能與容量](17-performance.md)：context 與模型容量
- [AGENT.md](../AGENT.md)：`agent.json` 欄位與模型設定
