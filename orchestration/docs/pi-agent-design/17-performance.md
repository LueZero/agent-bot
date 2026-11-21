# Ch.17 — 效能、Context 容量與成本

這篇說明模型 context 容量怎麼決定、多個對話同時使用同一台模型伺服器時要注意什麼、超量時平台怎麼處理，以及目前還缺哪些量測。適合部署模型伺服器、調整 `agent.json` 或排查「context 超量」錯誤的人。

對照教材：*claude-code-from-source* Ch.17 Performance。

## 本篇重點

- **判定：部分符合。**
- **有效 context = min(`agent.json` 宣告值, 模型伺服器實際載入值)。** 平台不會依並行數切分 context。
- 多個對話並行時共用模型伺服器的 KV cache，部署必須滿足：**載入的 context ≥ parallel × 單一對話峰值**（建議每個槽 ≥ 32768）。
- 短暫超量會退避後重試，前端顯示「模型重試 N/M」；單則訊息放不下時，送出前就回 `CONTEXT_EXCEEDED`，不寫入歷史；失敗的回合會回捲，Session 不會損壞。
- 平台固定開銷（system prompt＋工具定義）約 11K tokens。
- 仍缺：啟動、首字延遲、工具延遲等量測，以及依 Agent 角色的成本設定。

## 設計原則（教材）

- 先量測，再優化。
- 啟動時重疊 I/O 與模組載入，延後不需要的 import。
- 輸出保留量依 p99 設定，被截斷時再提高。
- Prompt 穩定的部分放前面，常變動的放後面，利於快取。
- 工具結果要有單次與累積的預算。
- Context 大小依模型與任務設定。
- 快取鍵保持穩定。
- 搜尋先用便宜的預篩選。

## pi 框架提供什麼

- 模型設定：`contextWindow`、`maxTokens`、取樣參數。
- 自動與手動壓縮（compaction）：門檻、保留量、保留最近訊息。
- 模型請求失敗的自動重試（次數與退避基準由平台政策提供）。
- 每回合的 token 用量回報。

## 本平台怎麼用

### 有效 context 與輸出上限

| 項目 | 規則 |
|---|---|
| 適用範圍 | 以 `baseUrl` 連線的模型（地端模型伺服器） |
| 有效 context | min(`agent.json` 宣告值，未宣告時 32768；模型伺服器實際載入值) |
| 實際載入值 | provider 為 LM Studio 時，從 `/api/v0/models/<model>` 讀取 `loaded_context_length`，快取 30 秒；其他伺服器只用宣告值 |
| 最大輸出 | min(宣告值，未宣告時 8192；max(1024, 有效 context 的 25%)) |

### 多對話並行

- 同一台模型伺服器上的所有對話共用 KV cache；平台不會替每個對話預先切分 context。
- 因此部署時要讓「載入的 context ≥ parallel × 單一對話峰值」，建議每個並行槽至少 32768。
- 伺服器回報「Context size has been exceeded」這類短暫超量時，Runner 隨機等待 5～20 秒，再交給 pi 的重試機制（預設最多 `modelMaxRetries` 3 次）；前端顯示「模型重試 N/M」。

### 送出前的保護

- 送出前估算 token（中日韓文字約每字 1 token，其他字元約每 4 字 1 token）。單則訊息加上固定開銷放不下時，直接回 `CONTEXT_EXCEEDED`，訊息不寫入歷史。
- 模型伺服器仍回報溢位時，該回合回捲，避免 Session 被半成品污染。

### 其他預算

- `runtime-policy` 依任務模式（執行、分析、設計）設定輸出與保留 context；每次 prompt 最多 100 個回合、140 次工具呼叫，並有重複呼叫偵測。
- 讀取共享文字檔超過 200 KB 會截斷。
- SSE 與 `done` 事件回傳 token 與 context 使用量；Session 紀錄保存快取讀寫 token 與成本欄位。
- 範例協調者 `main` 自帶的 `models.json`（24576／4096）比父 Session 保守，子代理人子程序使用它；沒有提供 `models.json` 的 Agent 由 Runner 依有效上限自動產生。

程式位置：[`model-capacity.ts`](../../container/runner/src/model-capacity.ts)、[`context-guard.ts`](../../container/runner/src/context-guard.ts)、[`runtime-policy.ts`](../../container/runner/src/runtime-policy.ts)。

## 限制與待補

- 只有 LM Studio 能讀到實際載入的 context；其他伺服器設定錯誤時只能靠執行期錯誤發現。
- 沒有 GPU 佇列或准入指標；超量只能事後退避。
- 各 Agent 都用相近的模型與工具預設，缺少依角色的成本設定。
- `AGENTS.md`／Skills 偏大，常駐 token 成本高。
- 沒有穩定／變動 Prompt 區段的劃分、快取鍵版本與快取命中儀表板。
- 自訂工具、子代理人、委派結果沒有累積預算。
- 部分記憶體中的 Map 沒有容量指標。
- 沒有啟動、首字延遲、工具延遲、壓縮延遲的 p95／p99。
- 地端模型的成本欄位固定為 0，無法反映 GPU 時間與排隊。
- 完整的 provider 請求紀錄會增加 I/O 與敏感資料風險。

## 建議方向與驗收

| 層級 | 應有的上限 |
|---|---|
| 請求 | 輸入字數、附件大小、期限 |
| 回合 | 最大輸出、工具呼叫數、工具結果大小 |
| Session | Context、工具結果總量、活躍時間 |
| Agent | 並行 Session、子工作數、GPU 佇列 |
| 租戶 | 請求、token／GPU 秒數、儲存、對外變更 |

所有超限都應回傳有型別的原因，而不是默默截斷。

驗收：

- 儀表板可看啟動、首字延遲、tokens/sec、工具延遲、快取、壓縮、委派與佇列。
- 每個 Agent 有明確的模型、context 與成本設定。
- Prompt 穩定前綴變更時，CI 快照會顯示差異。
- 超大的工具、子代理人、委派結果不會超過 Session 預算。
- fork、MCP、並行等優化要先以量測證明值得，再上線。

## 相關文件

- [Ch.05 Agent 迴圈](05-agent-loop.md)：壓縮與重試
- [Ch.07 並行](07-concurrency.md)：並行與准入
- [Ch.09 Fork](09-fork-agents.md)：快取共用
- [AGENT.md](../AGENT.md)：模型設定
- [COMPACTION.md](../COMPACTION.md#多對話並行共用-kv-cache)：對話壓縮與多對話並行的容量規劃
