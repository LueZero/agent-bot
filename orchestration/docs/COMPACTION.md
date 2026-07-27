# 壓縮

> 本文件保留為壓縮參數、事件與操作參考。Agent loop 的符合度與生命週期見 [`pi-agent-design/05-agent-loop.md`](pi-agent-design/05-agent-loop.md)，Context／成本預算見 [`pi-agent-design/17-performance.md`](pi-agent-design/17-performance.md)。壓縮不能替代工具結果預算，也不能解決 Session 競態。

本文件說明 Runner 對 pi-coding-agent 壓縮（Compaction）功能的整合策略、各模型適配方式，以及前台互動行為。

官方文件：[earendil-works/pi compaction.md](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/compaction.md)  
---

## 分層 Context 保護管線（目前實作）

設計原則：Pi 內建工具使用 SDK 原生輸出保護；自訂工具原樣回傳；對話累積再由 LLM 摘要壓縮。

手動與自動壓縮都使用 Pi 原生文字 summary、cut point、`firstKeptEntryId` 與 recent messages。不掛載 `session_before_compact` 客製 summarizer／checkpoint validator；`makePublicProgressExtension()` 與 `makeFinalResponseGuardExtension()` 只處理公開進度與 final answer，並不參與本管線。

```
工具執行完成
     ↓
[Pi 工具層] read/bash 截斷 → 2,000 行或 50KB（0 API）
     ↓
[Pi compaction] 閾值檢查  → LLM 生成摘要（1 API，由 pi library 觸發）
     ↓
[Pi 錯誤事件] compaction_end(errorMessage) → 壓縮失敗可回報
     ↓
[Watchdog] compaction watchdog → compaction_start 後逾時無結束才 abort
```

### Watchdog：compaction（`prompt.routes.ts`）

**觸發**：收到 `compaction_start`  
**解除**：收到 `compaction_end` 或 request 結束  
**機制**：自動與手動壓縮都有獨立 watchdog，不取代主 prompt timeout。`RUNNER_COMPACTION_TIMEOUT_MS` 程式預設 300,000ms（5 分鐘），設為 `0` 可停用  
**目的**：Pi 正常錯誤會 emit 含 `errorMessage` 的 `compaction_end`；watchdog 只處理 provider 掛起、事件未結束等真正無回應情境，不影響普通 follow-up 或工具執行。

**log 範例**：
```
[WARN] watchdog:compaction — no compaction_end after 300000ms, aborting compaction
```

此 watchdog 是壓縮流程的最後安全網：如果摘要請求沒有正常結束，逾時後取消壓縮並解除 SSE 卡死。

### 工具輸出保護

Pi 內建 `read` 會保留開頭並提示下一個 `offset`；`bash` 保留結尾，完整輸出另存暫存檔。Runner 不再對 Pi 內建工具進行第二次 tool-result 截斷，避免丟失 Pi 提供的接續資訊。

Runner 目前不對平台／專案自訂工具施加通用截斷，也不另存完整工具輸出；結果原樣進入 Pi 對話。這可避免在尚未有實測數據前，因通用頭尾截斷而遺失工具特有的重要資訊。Pi 內建 `read` / `bash` 仍使用 SDK 本身的輸出管理。設計缺口與目標預算見 [Ch.06 Tools](pi-agent-design/06-tools.md) 與 [Ch.17 Performance](pi-agent-design/17-performance.md)。

### LLM 摘要壓縮（pi library 內建）

詳見下方「Library 壓縮機制（官方設計）」章節。Pi 內建工具的原生限制可降低單一 `read` / `bash` 結果風險；自訂工具目前不截斷，摘要壓縮負責處理已進入對話的累積歷史。

---

## 壓縮的必要性

Agent 每輪對話都會把完整歷史送進 LLM context。隨對話增長，context 填滿時：

- **雲端模型**：API 回傳 context overflow 錯誤（HTTP 4xx）
- **小視窗地端模型**：LLM 直接截斷輸出（`finish_reason: "length"`），不拋錯

壓縮以 LLM 生成的對話摘要取代早期歷史，將 context 縮減至可用範圍內繼續對話。

---

## Library 壓縮機制（官方設計）

### 觸發條件

```
contextTokens > contextWindow - reserveTokens
```

| 觸發條件 | 說明 | 壓縮後行為 |
|---------|------|-----------|
| **Overflow**（Case 1）| LLM 回傳 context overflow 錯誤 | 壓縮後自動 retry（`willRetry: true`）|
| **Threshold**（Case 2）| 達到 `reserveTokens` 緩衝邊界 | 壓縮後不自動 retry，等使用者下一輪觸發 |

判斷點呼叫時機：
1. **每次 agent run 完成後**（`_handlePostAgentRun` → `_checkCompaction`）
2. **下一次 `prompt()` 開始前**（library 主動檢查 lastAssistant，包含先前 aborted 回應）

### 壓縮後 LLM 實際接收的 context

```
┌────────┬─────────┬─── kept messages ───┐
│ system │ summary │ usr ass tool ass ... │
└────────┴─────────┴─────────────────────┘
```

`keepRecentTokens`：從最新訊息往回累加估算 token 數，直到達到此限制為止，這些訊息不被壓縮。

### 自動壓縮 vs 手動壓縮

官方明確指出：**`/compact` 和自動壓縮使用完全相同的機制**。  
Runner 的處理也一致——兩條路徑都呼叫同一個 `estimatePostCompactionTokens(entry.session, entry)` 計算 `tokensAfter`，並發送相同格式的 `compaction_end` SSE 事件。

---

## 壓縮設定策略

### Library Default（適用雲端大視窗模型）

```json
{ "reserveTokens": 16384, "keepRecentTokens": 20000 }
```

設計給 200k+ token 的雲端模型（OpenAI、Anthropic、GitHub Copilot 等）。  
這些模型的 `agent.json` **不設定 `contextWindow`**，Runner 直接使用 library default。

### 明確設定 Context Window 的模型

`reserveTokens` 的官方語意：**LLM 輸出空間**，不含系統提示（sysPrompt 已在 provider prompt usage 內）。

Runner 在 `createAgentSession` 前一次設定：

```typescript
// ≤32K 模型：保留至少 contextWindow 30% + 1.85× maxTokens 取較大值
//   原因：前景 subagent 的 tool_result 最大可達數千 token，
//   需留足夠 headroom 讓 parent LLM 在 tool_result 注入後仍可完成回應
// >32K 模型：只需留輸出空間 1.2× maxTokens
const smReserveTokens = ctxWindow <= 32768
  ? Math.max(Math.ceil(smMaxTokens * 1.85), Math.floor(ctxWindow * 0.30))
  : Math.ceil(smMaxTokens * 1.2);
const keepRecentTokens = Math.max(4096, Math.floor(contextWindow * 0.10));
SettingsManager.inMemory({ compaction: { reserveTokens: smReserveTokens, keepRecentTokens } });
```

`reserveTokens` 與 `keepRecentTokens` 在 Session 建立時固定，不會在每一輪動態修改 SettingsManager。Runner 會從 `usage.input + cacheRead + cacheWrite` 反推 system prompt + tool definitions overhead，用途只有監控與壓縮後 `tokensAfter` 估算。

壓縮 reserve 使用 session 級 `agent.json.maxTokens`，不使用 execution/design/analysis 的單次任務輸出上限；因為 SettingsManager 在 Session 建立時只設定一次。這會比當下 4K／8K 回應上限更保守，但不會導致溢出。

目前各主要 Agent 設定為 `contextWindow=131072, maxTokens=18192`，因此：

```
reserveTokens    = ceil(18192 × 1.2) = 21,831
threshold        = 131072 - 21831   = 109,241
keepRecentTokens = floor(131072 × 0.10) = 13,107
```

overhead 監控 log 示例：
```
compaction:overhead:restored promptTokens=12323 msgEst=4053 overhead=8270
```

### 模型類型對應表

| 模型類型 | 代表 | `contextWindow` | 壓縮設定來源 |
|---------|------|----------------|-------------|
| 雲端大視窗 | OpenAI GPT-4o、Claude Opus、GitHub Copilot | 未設定 | Library default |
| 明確視窗模型 | 目前各 Agent、Ollama、vLLM、OpenAI-compat | 明確設定 | Runner 建立 Session 時依公式縮放 |

---

## 子代理人呼叫對 Parent Context 的影響

### 核心事實

子代理人（pi-subagents）在**獨立 child session** 執行，其內部多輪 turn 完全不進入 parent context。  
但子代理人**執行結果**會以 `tool_result` 訊息注入 parent context，大小差異極大：

| 呼叫模式 | tool_result 大小 | Parent context 增長 | 溢出風險 |
|---------|----------------|-------------------|--------|
| **背景（async: true）** | `{ runId: "..." }` ≈ 50 tokens | 微小（~200 tokens） | 低 |
| **前景（async: false）+ 大輸出** | 完整 scout/reviewer 輸出，2,000–8,000+ tokens | 可能單輪超出 headroom | **高** |
| **前景 + `outputMode: "file-only"`** | 檔案路徑引用 ≈ 50 tokens | 微小 | 低 |

### 為什麼前景大輸出危險

Pi 不會在同一次 agent run 的「工具結果注入」與「下一個模型 turn」之間插入壓縮；它在 agent run 結束後或下一次 `prompt()` 開始前檢查。  
在同一次 `prompt()` 呼叫內：

```
turn N:   parent LLM 決定呼叫 subagent 工具
          → subagent 在 child session 執行（不占 parent context）
          → tool_result（大輸出，5000 tokens）注入 parent context  ← 壓縮不介入
turn N+1: parent LLM 處理大 tool_result → 若超過 contextWindow → 爆炸
```

目前 131K 設定會在約 109,241 tokens 觸發 threshold，並保留 21,831 tokens 的回應／工具回合緩衝。壓縮後實際 headroom 取決於 system/tool overhead、摘要大小與保留的 13,107 recent tokens，不能沿用舊 24K 範例的固定 6,180 數字。前景 subagent 的大輸出仍可能在單一 agent run 內快速消耗緩衝。

### 緩解方式

```typescript
// ❌ 危險：前景 scout 全輸出回到 parent（可能 3000-6000 tokens）
subagent({ agent: "scout", task: "分析整個 /workspace" })

// ✅ 安全：輸出存檔，parent 只收到 50 token 的路徑引用
subagent({ agent: "scout", task: "分析整個 /workspace",
           output: "context.md", outputMode: "file-only" })

// ✅ 安全：背景執行，tool_result 只有 runId（~50 tokens）
subagent({ agent: "scout", task: "分析整個 /workspace", async: true })
```

---

## 截斷偵測（`truncated` 事件）

模型以 `finish_reason: "length"` 結束時，可能是單次輸出達到 `max_tokens`，也可能是可用 Context 不足；僅靠此欄位不能區分。Runner 在 `done` 事件附加 `truncated: true` 旗標：

```
lastAssistant.stopReason === "length"
  → done { ..., truncated: true }
  → 前台顯示「輸出長度上限或 Context 不足」警告
  → 下一輪 prompt() 時 library 重新檢查；只有實際超過 compaction threshold 才會壓縮
```

---

## SSE 事件流

### 自動壓縮（送訊息中途觸發）

```
→ POST /sessions/:id/prompt/stream
  ← data: { type: "compaction_start", reason: "threshold" }
  ← data: { type: "compaction_end", summary: "...", tokensBefore: 110000, tokensAfter: 25000, willRetry: false }
  ← data: { type: "done", contextInputTokens: 25000, contextWindow: 131072 }
```

> `contextInputTokens` 在本輪有自動壓縮時使用 `tokensAfter`（估算值），
> 而非 `lastAssistant.usage.input`（那是壓縮前的舊值）。

### 手動壓縮（前台壓縮按鈕）

```
→ POST /sessions/:id/compact/stream
  ← data: { type: "compaction_start" }
  ← data: { type: "compaction_end", summary: "...", tokensBefore: 108000, tokensAfter: 24000, willRetry: false }
  ← data: { type: "done", contextInputTokens: 24000, contextWindow: 131072 }
```

兩種壓縮的 `tokensAfter` 計算完全相同，都呼叫 `estimatePostCompactionTokens(entry.session, entry)`。

---

## tokensAfter 估算方式

### 估算的必要性

壓縮後 `session.messages` 是重建後的精簡版（compactionSummary + 保留近期訊息）。此時：
- 歷史 assistant 的 `usage.input` 是壓縮前舊值，**不代表壓縮後的 context 大小**
- `calculateContextTokens(usage)` 需要 live Usage object，壓縮後不存在

### LLM 接收的 token 組成

```
promptTokens = usage.input + usage.cacheRead + usage.cacheWrite
             = sysPrompt_tokens + tool_definitions_tokens + messages_tokens
```

`tool_definitions_tokens` 不在 `session.messages`，也不在 `session.systemPrompt`，
是 library 自動注入的工具 schema，main agent 約 5,000–6,000 tokens。若漏算，估算偏低 ~50%。

### 共用函式結構

```
session-manager.ts
├── recalcOverheadFromSession(entry, session, sessionId, logPrefix?)
│     找壓縮邊界後最後一筆有效 assistant，計算：
│       overhead = promptTokens - estimateTokens(msgsBeforeAsst)
│     再呼叫 applyOverheadToEntry
│
├── applyOverheadToEntry(entry, overhead, sm, agentConfig, sessionId)
│     更新 entry.toolsAndSysOverhead
│     不修改 SettingsManager；供監控與 tokensAfter 估算
│
prompt.routes.ts
└── estimatePostCompactionTokens(session, entry?)
      msgTokens  = estimateTokens(msgs)  ← chars/4 per-role estimate
      overhead   = entry.toolsAndSysOverhead ?? sysPrompt.length/4
      return msgTokens + overhead
```

### 呼叫時機

| 時機 | 路徑 | log 標記 |
|------|------|---------|
| Session resume（容器重啟）| `createSession(isResume=true)` | `compaction:overhead:restored` |
| 正常輪次 done 事件後 | `prompt/stream` done handler | `compaction:overhead` |
| 壓縮完成計算 tokensAfter | `compaction_end` handler（自動/手動）| — |

### stats 端點（GET /sessions/:id/stats）三情境

重整頁面時前台呼叫此端點取得目前 context 用量、保留額度與活動統計。Token 取值仍分為三種情境：

| 情境 | 判斷方式 | 取值來源 | 精確度 |
|------|---------|----------|--------|
| **未壓縮** | `msgs[0].role !== 'compactionSummary'` | Pi `calculateContextTokens(lastAsst.usage)` | Provider 回傳值 |
| **已壓縮、尚無新回應** | 無 `timestamp > compactionTs` 的 assistant | `estimatePostCompactionTokens`（含 overhead 校準）| 估算；中文、圖片與工具 schema 可能使偏差變大 |
| **已壓縮、已繼續對話** | 找到 `timestamp > compactionTs` 的 assistant | Pi `calculateContextTokens(postCompactionAsst.usage)` | Provider 回傳值 |

同一 response 另外包含：

- `contextBudget`：`reservedTokens`、`usableTokens`。
- `activeContextActivity`：壓縮後 `session.messages` 中實際仍存在的訊息、Assistant、工具呼叫、工具結果與錯誤數；已被 summary 取代的舊工具不列入。
- `lastPromptActivity`：JSONL active branch 最近一筆 user prompt 之後的回合與工具統計；沒有 user prompt 時為 `null`。

這些統計由 session／JSONL 客觀計算，不從 compaction summary 解析，也不需送提示詞給模型。

### done 事件 contextInputTokens

| 本輪是否有壓縮 | `contextInputTokens` 來源 |
|--------------|--------------------------|
| 無壓縮 | Pi `calculateContextTokens(lastAsst.usage)`（與 SDK 壓縮門檻同口徑）|
| 有壓縮（threshold）| `estimatePostCompactionTokens()`（估算，LLM 不重新呼叫）|
| 有壓縮（overflow+retry）| retry 後 Pi `calculateContextTokens(lastAsst.usage)` |

---

## 前台互動行為

| 情境 | 前台行為 |
|------|---------|
| 自動壓縮成功 | TraceCard 立即顯示壓縮事件（tokensBefore / tokensAfter）；進度條立即更新 |
| 手動壓縮成功 | 進度條立即更新；刷新訊息列表與 session stats；TraceCard 3 秒後清除 |
| 手動壓縮 `errorMessage` 含 "Already compacted" | 顯示提示：「對話已是壓縮後狀態，無需再次壓縮」|
| 其他壓縮失敗 | 顯示錯誤：`壓縮失敗：<errorMessage>` |
| Provider 掛起、`compaction_end` 未到達 | 壓縮 watchdog（預設 5 分鐘）取消壓縮並解除 SSE；正常 provider 錯誤由 `compaction_end.errorMessage` 回報 |
| `truncated: true` | 顯示「輸出長度上限或 Context 不足」；只有實際超過 threshold 時才會自動壓縮 |

---

## 相關檔案

| 檔案 | 職責 |
|------|------|
| `container/runner/src/session-manager.ts` | `recalcOverheadFromSession`、`applyOverheadToEntry`；建立 session 時注入 `compactionSettings` |
| `container/runner/src/routes/prompt.routes.ts` | `estimatePostCompactionTokens`；攔截 `compaction_end` 計算 `tokensAfter`；組合 stats response |
| `container/runner/src/services/session-activity.service.ts` | 從 active context 與 JSONL branch 計算工具／回合活動統計 |
| `container/runner/src/controllers/prompt.controller.ts` | 處理 SSE 事件；`compaction_end` 只 log，send 由 route 負責 |
| `web/src/pages/claw/ChatPage.tsx` | 接收 SSE 事件；TraceCard；截斷警告；reload 與手動壓縮後刷新 stats |
