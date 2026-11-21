# Context 與壓縮（Compaction）

這份文件說明代理人對話變長時，平台如何控制送進模型的 context：何時壓縮、可用空間怎麼算、多個對話共用同一台地端模型伺服器時要怎麼設定，以及訊息太長時會發生什麼事。適合部署地端模型的維運人員，以及要修改 Runner 壓縮相關程式的開發者。

相關文件：Agent loop 與生命週期見 [`pi-agent-design/05-agent-loop.md`](pi-agent-design/05-agent-loop.md)，工具輸出預算見 [`pi-agent-design/06-tools.md`](pi-agent-design/06-tools.md)，效能與成本見 [`pi-agent-design/17-performance.md`](pi-agent-design/17-performance.md)。壓縮機制本身來自 pi 函式庫，官方說明見 [pi compaction.md](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/compaction.md)。

---

## 重點摘要

| 規則 | 說明 |
|---|---|
| 有效 context 取較小值 | `min(agent.json 的 contextWindow, 模型伺服器實際載入的 context)`，每次 prompt 前查詢（快取 30 秒）。 |
| 固定 overhead 約 11.4K | 每次請求都會送出 system prompt＋工具定義，實測約 11.4K tokens，不屬於對話內容。 |
| 32K context 偏緊 | 壓縮門檻約 17.6K，扣掉 overhead 後對話只剩約 6K；建議 65536 以上（並行時每個平行槽至少 32768）。 |
| 並行共用 KV cache | 地端伺服器的 `parallel` 個平行槽共用同一份 context；需滿足 `載入的 context ≥ parallel × 單一對話峰值`。 |
| 短暫超量會自動重試 | 隨機等待 5～20 秒後交給 pi 重試（預設 3 次），前台顯示「模型重試 N/M」。 |
| 單則訊息太長直接拒絕 | 送出前估算放不下就回 `CONTEXT_EXCEEDED`，不寫入歷史。 |
| 超窗回合會回捲 | 壓縮重試後仍超窗，該回合會從上下文移除，避免 Session 之後每輪都失敗。 |
| 平台不切分 context | 平台不會依 `parallel` 把 context 分給各對話，也不做容量下限檢查；容量是部署設定的責任。 |

---

## 為什麼需要壓縮

代理人每一輪都會把完整對話歷史送進模型。對話越長，context 越滿：

- **雲端模型**：超過上限時 API 回傳 context overflow 錯誤。
- **地端小視窗模型**：可能直接截斷輸出（`finish_reason: "length"`），不一定報錯。

壓縮會請模型把較早的歷史寫成摘要，用摘要取代舊訊息，保留最近的對話，讓對話能繼續。

---

## Context 保護的分層

```
工具執行完成
     ↓
[pi 工具層] read / bash 自動截斷（2,000 行或 50KB，不呼叫模型）
     ↓
[pi 壓縮] 超過門檻 → 由模型產生摘要
     ↓
[錯誤回報] compaction_end 帶 errorMessage → 前台顯示壓縮失敗
     ↓
[Watchdog] 壓縮開始後太久沒有結束 → 中止
```

- **工具輸出**：pi 內建 `read` 保留開頭並提示下一個 `offset`；`bash` 保留結尾，完整輸出另存暫存檔。Runner 不對內建工具再截斷一次；平台與專案自訂工具的結果原樣進入對話，目前不做通用截斷。
- **壓縮**：手動與自動壓縮都使用 pi 原生的文字摘要、切點（`firstKeptEntryId`）與保留近期訊息，Runner 不掛自訂摘要器。
- **壓縮 Watchdog**：收到 `compaction_start` 後計時，收到 `compaction_end` 或請求結束時解除。逾時值是 [`agents/runtime-policy.json`](../agents/runtime-policy.json) 的 `compactionTimeoutMs`（預設 300,000ms），且受 Run 總期限約束；必須是正整數，設為 `0` 會被政策驗證拒絕。
  - 逾時錯誤碼為 `COMPACTION_TIMEOUT`；若 Run 總期限先到則為 `TIMEOUT`。
  - 取消後若無法確認已停止，回報 `STOP_UNCONFIRMED`，Run 維持 `cancelling` 並鎖住 Session，不會把 SSE 結束當作已停止。
  - 一般的模型錯誤會由 `compaction_end.errorMessage` 回報，Watchdog 只處理「完全沒回應」的情況。

---

## 壓縮何時觸發

```
contextTokens > contextWindow − reserveTokens
```

| 觸發方式 | 情境 | 壓縮後 |
|---|---|---|
| Overflow | 模型回傳 context overflow 錯誤 | 自動重試本輪（`willRetry: true`） |
| Threshold | 用量超過門檻 | 不自動重試，下一輪照常進行 |

pi 在兩個時間點檢查：每次 agent run 結束後，以及下一次 `prompt()` 開始前。**同一次 agent run 內，「工具結果寫入」與「下一個模型回合」之間不會壓縮**，所以預留空間（`reserveTokens`）必須夠大。

壓縮後模型實際收到的內容：

```
┌────────┬─────────┬─── 保留的近期訊息 ───┐
│ system │ 摘要    │ user assistant tool … │
└────────┴─────────┴──────────────────────┘
```

`keepRecentTokens` 決定保留多少近期訊息：從最新訊息往回累加，直到達到這個 token 數。

手動壓縮（前台壓縮按鈕）與自動壓縮使用相同機制，Runner 也用同一個函式計算壓縮後用量。

---

## 壓縮參數怎麼算

### 雲端大視窗模型

`agent.json` 沒有 `baseUrl`、也沒有設定 `contextWindow` 的模型，直接使用 pi 預設值：

```json
{ "reserveTokens": 16384, "keepRecentTokens": 20000 }
```

### 有明確 context 的模型（地端 OpenAI 相容伺服器等）

Runner 建立 Session 時依「有效 context」與「有效 maxTokens」計算（`runtime-policy.ts` 的 `calculateReservedContextTokens`）：

```typescript
// ≤ 32K：至少保留 30% 的 context，或 1.85 倍輸出上限，取較大值
// > 32K：保留 1.2 倍輸出上限
reserveTokens = contextWindow <= 32768
  ? Math.max(Math.ceil(maxTokens * 1.85), Math.floor(contextWindow * 0.30))
  : Math.ceil(maxTokens * 1.2);
keepRecentTokens = Math.max(4096, Math.floor(contextWindow * 0.10));
```

- `reserveTokens` 是留給模型輸出與工具回合的緩衝。小視窗保留較多，因為中文的 token 密度比 pi 的 chars/4 估算高，且前景 subagent 的結果可能一次帶進數千 tokens。
- 使用 Session 層級的有效 `maxTokens`，不是單次任務的輸出上限，因此偏保守但不會溢出。
- 每次 prompt 前若有效值改變，Runner 透過 SettingsManager 的公開 API `applyOverrides()` 更新壓縮設定、模型的 `contextWindow`／`maxTokens`，以及 subagent 使用的 `models.json`。

---

## 有效 Context：以模型伺服器實際載入值為準

`agent.json` 的 `contextWindow` 是**上限**，不保證伺服器真的載入這麼大。例如 LM Studio 以 JIT 載入、或閒置卸載後重新載入時，會使用伺服器自己的設定：曾遇到宣告 131072、實際只載入 32768 的情況。若平台照 131072 規劃，壓縮門檻約 109K，但模型在 32K 就會拒絕請求。

Runner（`container/runner/src/model-capacity.ts`）的做法：

1. **查詢實際值**：`provider` 為 `lmstudio` 時讀取 `GET <baseUrl 的 origin>/api/v0/models/<model>`，只有 `state=loaded` 才採用 `loaded_context_length`。逾時 2 秒、結果快取 30 秒；查不到（未載入、其他伺服器、錯誤）就沿用 `agent.json`。
2. **有效 context**：`min(agent.json.contextWindow, loaded_context_length)`；`agent.json` 未設定時以 32768 為預設。
3. **有效 maxTokens**：`min(agent.json.maxTokens, max(1024, floor(有效 context × 0.25)))`，避免輸出上限太大導致保留空間超過整個視窗、每輪都在壓縮。
4. **全面套用**：壓縮門檻、前台 context 進度條、`contextBudget`、單則訊息上限檢查、subagent 的 `models.json` 都使用同一組有效值。
5. **紀錄**：建立 Session 時有收斂會記 `model:limits:clamped`；長壽 Session 在 prompt 前發現改變會記 `model:limits:changed`。

模型尚未載入時（第一次 JIT 載入前）無法得知實際值，第一輪會沿用 `agent.json`；若因此超窗，pi 會視為 overflow 並壓縮重試，下一輪起就使用實際值。**正式環境請在模型伺服器上固定載入的 context 與平行數，不要依賴 JIT 預設值。**

### 容量規劃表

以 `agent.json` 宣告 131072／18192、固定 overhead 約 11.4K 為例：

| 伺服器載入的 context | 有效 context / maxTokens | reserveTokens | 壓縮門檻 | 扣除 overhead 後的對話空間 | 單則訊息上限（約） |
|---|---|---|---|---|---|
| 32,768 | 32,768 / 8,192 | 15,156 | 17,612 | 約 6K（可用但偏緊） | 約 13K |
| 65,536 | 65,536 / 16,384 | 19,661 | 45,875 | 約 34K | 約 38K |
| ≥ 131,072 | 131,072 / 18,192 | 21,831 | 109,241 | 約 98K | 約 101K |

- 固定 overhead = system prompt＋工具定義 schema。Runner 從模型回報的 prompt usage 反推實測值（約 11.4K）；還沒有實測值時用 `estimateFixedOverhead` 估算（約 11.5K）。
- 單則訊息上限 = 有效 context − maxTokens − 固定 overhead（見下方〈單則訊息太長〉）。

---

## 多對話並行：共用 KV Cache

**結論：地端模型伺服器的 context 是所有同時進行的請求共用的，請依並行數設定足夠的 context。**

LM Studio、llama.cpp 的平行預測（`parallel`）讓多個請求同時執行，但它們共用同一份載入的 context（KV cache）。`loaded_context_length` 是**所有進行中請求的合計上限**，不是每個請求各自擁有。合計超過時，伺服器回傳 `Context size has been exceeded.`，**連已經在進行中的請求也會失敗**。

多個請求可能來自：同一使用者的多個對話、平行委派（`delegate_parallel`）、subagent、其他主機的 Runner，或平台以外的程式。超過 `parallel` 數量的請求由伺服器自行排隊。

### 部署要求

```
載入的 context ≥ parallel × 單一對話峰值 context
```

| 設定 | 適用情況 |
|---|---|
| parallel 1 ＋ 32768 | 一次只跑一個對話；對話空間偏緊 |
| parallel 2 ＋ 65536 以上 | 每槽約 32K，可同時跑 2 個對話 |
| parallel 2 ＋ 131072 | 每槽約 64K，較寬裕，建議用於長對話與委派 |

以平台固定 overhead 約 11K 計算，**每個平行槽建議至少 32768**。平台不會依 `parallel` 切分 context，也不做容量下限檢查；這是模型伺服器的部署設定。

### 實測結果（32768 context、parallel 2）

| 測試 | 結果 |
|---|---|
| 單一請求 28K 輸入 | 成功；輸入＋輸出達 32768 時以 `finish=length` 截斷 |
| 2 個 28K 請求同時 | 兩個都回 `Context size has been exceeded.` |
| 3 個 24K 請求同時 | 1 個成功、2 個失敗 |
| 3 個一般短對話同時（平台） | 全部成功 |
| 3 個帶大量內容的對話同時（平台） | 重試 3 次後失敗：重試期間其他請求仍佔用 context，無法自行排開 |
| 內容相同的並行請求 | 共用 prefix cache，不會出錯（不能當作容量足夠的證明） |

大量內容並行失敗是**部署容量不足**，不是平台缺陷。**上線前待辦：** 依上表調整模型伺服器（例如 parallel 2 搭配 65536 以上）後，重新執行大量內容的並行測試。

### 短暫超量的處理：退避後重試

設定足夠時仍可能出現瞬間尖峰（例如平台外的程式也在用同一台伺服器）。pi 本身不會重試 `Context size has been exceeded.`，所以 Runner 在模型串流外包了一層（`withSharedContextBackoff`）：

1. 遇到此錯誤，先**隨機等待 5～20 秒**，避免多個失敗的請求同時重撞；取消時立即停止等待。
2. 把錯誤改標為 `Model server overloaded: shared context capacity is exhausted by concurrent requests (...)`，讓 pi 視為可重試的過載錯誤。
3. 由 pi 內建重試處理：[`runtime-policy.json`](../agents/runtime-policy.json) 的 `modelMaxRetries`（預設 3）與 `retryBaseDelayMs`（預設 2000，退避 2／4／8 秒）。
4. 每次重試以 SSE `model_retry` 事件通知；前台與委派進度顯示「模型重試 N/M」，結束時送 `model_retry_end`。
5. 重試用盡才以終止 `error` 回報上述 overloaded 訊息。

注意事項：

- **中途錯誤不是最終結果**：重試中的錯誤不代表失敗，只有本輪最後一則 assistant 訊息決定成功或失敗。
- 以模型錯誤或中止結束的回合，**不會**再補一個隱藏的「最終回覆」回合，避免增加負載。
- 真正的單一請求超窗錯誤不會被改標，仍由 pi 的壓縮處理；並行超量也不會觸發下方的回捲。

---

## 單則訊息太長：送出前拒絕、失敗後回捲

壓縮只能摘要「較早的歷史」，無法縮小最新這則訊息。pi 會先把訊息寫進 Session 歷史再呼叫模型；如果這則訊息本身就超過 context，它會留在歷史裡，之後每一輪都重送並失敗，Session 等於壞掉。平台原本的 32,000 字元上限（`MESSAGE_TOO_LONG`）是以英文估算，中文約 1 字 1 token，無法保證放得進小 context。

Runner（`container/runner/src/context-guard.ts`）分兩層處理：

| 階段 | 條件 | 行為 |
|---|---|---|
| 送出前 | 估算 tokens ＞ 有效 context − 輸出上限 − 固定 overhead | 不呼叫模型、不寫入歷史；串流回 `error`、同步 API 回 HTTP 413，錯誤碼 `CONTEXT_EXCEEDED`，提示縮短內容或改用上傳檔案 |
| 失敗後 | 壓縮重試後，本輪最終錯誤仍是 context overflow | 把 Session 的 leaf 回捲到本輪開始前，並寫入 `context-overflow-rolled-back` label entry 持久化；回 `CONTEXT_EXCEEDED`，下一則訊息從乾淨的上下文繼續 |

- **估算方式**：中日韓等全形字每字 1 token，其他字元每 4 字元 1 token。只看這一則訊息，不含歷史（歷史還能壓縮），避免誤擋。
- **固定 overhead**：優先用實測值；還沒有時用 `estimateFixedOverhead` 估算，最多算到 context 的一半。估算不準時（例如 token 密度很高的隨機字串）由第二層兜底。
- **回捲只移動目前分支**：被放棄的訊息仍留在 JSONL 與聊天紀錄中供稽核，但不再送進模型。Runner 重啟後依最後一筆 label entry 還原相同位置。

---

## 子代理人（subagent）對主對話 context 的影響

子代理人在**獨立的子 Session** 執行，內部的多輪對話不會進入主對話。但它的**執行結果**會以工具結果寫回主對話：

| 呼叫方式 | 寫回主對話的大小 | 風險 |
|---|---|---|
| 背景（`async: true`） | 只有 runId，約 50 tokens | 低 |
| 前景（`async: false`），完整輸出 | 可能 2,000～8,000+ tokens | **高** |
| 前景＋`outputMode: "file-only"` | 只有檔案路徑，約 50 tokens | 低 |

前景大輸出的風險在於：結果寫入後、下一個模型回合之前不會壓縮（見〈壓縮何時觸發〉），若此時已接近上限就會超窗。

```typescript
// ❌ 風險高：完整輸出寫回主對話
subagent({ agent: "scout", task: "分析整個 /workspace" })

// ✅ 輸出存檔，主對話只收到路徑
subagent({ agent: "scout", task: "分析整個 /workspace",
           output: "context.md", outputMode: "file-only" })

// ✅ 背景執行，主對話只收到 runId（被委派的 Session 不可用）
subagent({ agent: "scout", task: "分析整個 /workspace", async: true })
```

被委派的 Session 只能使用前景 subagent（不能背景、排程或串鏈），因此在被委派情境下應優先使用 `outputMode: "file-only"`。

---

## 輸出截斷提示（`truncated`）

模型以 `finish_reason: "length"` 結束時，可能是輸出達到 `maxTokens`，也可能是 context 不夠，單靠這個欄位無法區分。Runner 會在 `done` 事件加上 `truncated: true`，前台顯示「回應達到模型輸出長度上限，或可用 Context 不足」的提示。下一輪 prompt 時 pi 會重新檢查，只有真的超過門檻才會壓縮。

---

## SSE 事件

### 自動壓縮（送訊息途中觸發）

```
→ POST /sessions/:id/prompt/stream
  ← { type: "compaction_start", reason: "threshold" }
  ← { type: "compaction_end", summary: "...", tokensBefore: 110000, tokensAfter: 25000, willRetry: false }
  ← { type: "done", contextInputTokens: 25000, contextWindow: 131072 }
```

本輪有自動壓縮時，`contextInputTokens` 使用壓縮後的估算值 `tokensAfter`，而不是壓縮前的 `usage.input`。

### 手動壓縮（前台壓縮按鈕）

```
→ POST /sessions/:id/compact/stream
  ← { type: "compaction_start" }
  ← { type: "compaction_end", summary: "...", tokensBefore: 108000, tokensAfter: 24000, willRetry: false }
  ← { type: "done", contextInputTokens: 24000, contextWindow: 131072 }
```

### 模型重試

```
  ← { type: "model_retry", attempt: 1, maxAttempts: 3, delayMs: 2000, message: "Model server overloaded: ..." }
  ← { type: "model_retry_end", success: true, attempt: 1 }
```

---

## 壓縮後用量（`tokensAfter`）怎麼估

壓縮後的訊息已被重建（摘要＋保留的近期訊息），舊 assistant 訊息的 `usage.input` 是壓縮前的值，不能再用。因此 Runner 自行估算：

```
tokensAfter = 訊息估算（pi estimateTokens，約 chars/4）＋ 固定 overhead
```

- **固定 overhead**（system prompt＋工具 schema）不在 `session.messages` 裡，但每次請求都會送出；漏算會讓估算偏低很多。
- Runner 從最近一筆有效 assistant 的 prompt usage 反推：`overhead = (input + cacheRead + cacheWrite) − 之前訊息的估算`，存在 `entry.toolsAndSysOverhead`，只用於監控、估算與單則訊息檢查，不修改壓縮設定。

| 時機 | 位置 | log |
|---|---|---|
| Session 恢復（容器重啟） | `createSession(isResume=true)` | `compaction:overhead:restored` |
| 每輪正常結束 | `prompt/stream` 的 done 處理 | `compaction:overhead` |
| 壓縮完成 | `compaction_end` 處理（自動／手動） | — |

### 前台 context 用量

`done` 事件的 `contextInputTokens`：

| 本輪情況 | 來源 |
|---|---|
| 沒有壓縮 | pi `calculateContextTokens(lastAssistant.usage)`（與壓縮門檻同口徑） |
| Threshold 壓縮 | `tokensAfter` 估算值 |
| Overflow 壓縮並重試 | 重試後的 `calculateContextTokens(lastAssistant.usage)` |

重新整理頁面時，前台呼叫 `GET /sessions/:id/stats`：

| 情況 | 判斷 | 來源 |
|---|---|---|
| 未壓縮 | 第一則訊息不是 `compactionSummary` | 模型回報的 usage |
| 已壓縮、還沒有新回應 | 沒有比摘要更新的 assistant | `tokensAfter` 估算 |
| 已壓縮、已繼續對話 | 有比摘要更新的 assistant | 該 assistant 的 usage |

同一回應另含 `contextBudget`（`reservedTokens`、`usableTokens`）、`activeContextActivity`（目前仍在 context 中的訊息與工具統計）與 `lastPromptActivity`（最近一次使用者訊息之後的回合與工具統計，沒有時為 `null`）。這些都由 Session 紀錄直接計算，不需呼叫模型。

---

## 前台行為

| 情況 | 前台顯示 |
|---|---|
| 自動壓縮成功 | 立即顯示壓縮事件（壓縮前／後 tokens），更新進度條 |
| 手動壓縮成功 | 更新進度條、重新載入訊息與統計 |
| 已壓縮過（`Already compacted` / `Nothing to compact`） | 「對話已是壓縮後狀態，無需再次壓縮」 |
| 其他壓縮失敗 | 「壓縮失敗：<錯誤訊息>」 |
| 模型重試中 | 「模型重試 N/M」 |
| `truncated: true` | 輸出長度上限或 Context 不足的提示 |
| `CONTEXT_EXCEEDED` | 顯示錯誤，提示縮短內容或改上傳檔案 |

---

## 相關檔案

| 檔案 | 職責 |
|---|---|
| `container/runner/src/model-capacity.ts` | 查詢伺服器實際 context、計算有效上限；並行超量時退避並交給 pi 重試 |
| `container/runner/src/context-guard.ts` | 單則訊息 token 估算、`CONTEXT_EXCEEDED` 判斷、固定 overhead 估算、失敗回合回捲 |
| `container/runner/src/runtime-policy.ts` | `calculateReservedContextTokens`（壓縮保留空間公式） |
| `container/runner/src/session-manager.ts` | 建立 Session 時套用壓縮設定；`refreshModelLimits`；overhead 反推 |
| `container/runner/src/routes/prompt.routes.ts` | 送出前檢查、overflow 回捲、`tokensAfter` 估算、stats 回應 |
| `container/runner/src/controllers/prompt.controller.ts` | 轉送 `compaction_start`、`model_retry` 等 SSE 事件 |
| `container/runner/src/services/session-activity.service.ts` | 計算回合與工具活動統計 |
| `pi-web/src/pages/bot/ChatPage.tsx` | 前台接收 SSE、顯示壓縮、重試與截斷提示 |
