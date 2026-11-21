# Ch.04 — 模型 API、串流與逾時

這篇說明 Runner 怎麼連到模型（雲端或地端）、串流怎麼監控、逾時與重試由哪裡控制。適合要接新模型、調整逾時或排查「模型沒回應」問題的人。

對照教材：*claude-code-from-source* Ch.04 API Layer。

## 本篇重點

- **判定：部分符合。** 多 Provider、地端 `baseUrl`、SSE 串流、取消、用量回報、壓縮、集中式逾時政策與有限次重試都已實作。
- 所有逾時集中在 [`agents/runtime-policy.json`](../../agents/runtime-policy.json)，不要在 `agent.json` 或其他地方另設。
- 尚未實作：模型備援鏈（fallback）、Prompt Cache 管理、完整的 Provider 錯誤分類。

## 設計原則（教材）

- 用 Provider client factory 隔離各家差異。
- System prompt 穩定內容在前、變動內容在後，避免快取組合爆炸。
- 串流除了整體請求逾時，還要有「收到資料就重設」的閒置監控。
- 重試與備援要以事件回報，不默默等待。
- 同一 Session 內，輸出上限與快取設定保持穩定。

## pi 框架提供什麼

- `AuthStorage`／`ModelRegistry`：管理 Provider 登入與模型定義。
- 相容 OpenAI 的 completion 模型，可指定 `baseUrl` 連地端伺服器。
- `SettingsManager`：模型請求逾時與重試次數。
- 事件：`before_provider_request`、訊息更新、工具、壓縮、用量等，平台可訂閱。

## 本平台怎麼用

### 模型設定

- `agent.json` 定義 `provider`、`model`、`baseUrl`、`apiKey`、`contextWindow`、`maxTokens`、`temperature`、`topP`。
- [`model-loader.ts`](../../container/runner/src/model-loader.ts) 使用 pi 的 `AuthStorage`／`ModelRegistry`；有 `baseUrl` 時直接建立相容 OpenAI 的模型。
- 地端模型的有效 context 取 `agent.json` 宣告值與模型伺服器實際載入值的較小者（細節見 [Ch.17](17-performance.md)）。

### 逾時政策（`agents/runtime-policy.json`）

| 設定 | 預設 | 用途 |
|---|---|---|
| `runTimeoutMs` | 30 分 | 單一 Run 的總期限 |
| `connectTimeoutMs` | 45 秒 | 建立連線、控制請求 |
| `delegationTimeoutMs` | 29 分 | 委派的期限（比父 Run 短） |
| `modelRequestTimeoutMs` | 5 分 | 單次模型請求 |
| `modelIdleTimeoutMs` | 5 分 | 串流閒置多久視為卡住 |
| `compactionTimeoutMs` | 5 分 | 壓縮期限 |
| `cancelGraceMs` | 4 秒 | 取消後等待確認停止的時間 |
| `modelMaxRetries` | 3 | 模型暫時性錯誤的重試次數 |
| `retryBaseDelayMs` | 2 秒 | 重試退避的基準延遲 |

- Orchestrator 與 Runner 共用同一套 schema 驗證；每個 Run 保存當時的政策版本。
- 跨主機時，每個欄位取兩邊較嚴格的值（期限與重試次數取較小、退避延遲取較大），只能縮限、不能放寬。
- 首次取不到政策時拒絕工作；之後失聯只使用已驗證過的快取。
- 正式規格見 [需求 00001 設計規格](../requirements/00001/DESIGN-SPEC.md)。

### 串流監控與重試

- 每次 `before_provider_request` 啟動閒置監控；收到有效的訊息更新就重設。訊息結束、工具執行、壓縮期間停止監控。SSE 心跳不算模型活動。
- 模型暫時性錯誤由 pi 重試（最多 `modelMaxRetries` 次，指數退避）；Provider 內層重試關閉，避免次數相乘。
- 重試時送出 `model_retry` 事件，前端顯示「模型重試 N/M」。
- 委派遇到目標忙碌或傳輸結果不明時，不自動重送，避免重複副作用。
- 同步 prompt、SSE prompt、自動與手動壓縮共用同一套期限與監控。

### 除錯紀錄

- `RUNNER_LOG_FULL_PROVIDER_REQUESTS=1` 會記錄完整的模型請求，可能含 Prompt、工具結果與秘密，只應在受控的除錯環境短暫開啟。

## 限制與待補

- 沒有模型備援鏈；不同 Provider 的逾時細節仍需在真實部署驗收。
- 沒有明確管理 Prompt Cache 的層級、鍵或命中政策。
- System prompt 由 `AGENTS.md`、Skills、安全與操作提示組成，但沒有「穩定區／變動區」的契約。
- 完整請求紀錄沒有遮罩、保存期限與存取控制。
- 壓縮、對話洞察等內部工作是否改用較便宜的模型，沒有統一政策。

## 建議方向與驗收

- 若導入備援，必須限制 Provider、成本、資料落點與能力差異。
- 模擬「HTTP 200 後不再送資料」，能在閒置逾時內中止。
- 重試、備援、快取命中與 token 用量都能從 SSE 或指標觀察。
- 同一 Session 的穩定 system 前綴逐位元組相同。
- 完整請求紀錄預設關閉，開啟時自動遮罩並限期清除。

## 相關文件

- [Ch.05 Agent Loop](05-agent-loop.md)：Run 的終止與壓縮
- [Ch.17 效能與容量](17-performance.md)：context 與模型容量
- [AGENT.md](../AGENT.md)：`agent.json` 欄位與模型設定
