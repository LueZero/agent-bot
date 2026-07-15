# 壓縮

本文件說明 Runner 對 pi-coding-agent 壓縮（Compaction）功能的整合策略、各模型適配方式，以及前台互動行為。

官方文件：[earendil-works/pi compaction.md](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/compaction.md)  
四層壓縮參考：[s08_context_compact](https://github.com/shareAI-lab/learn-claude-code/tree/main/s08_context_compact)

---

## 四層漸進式壓縮管線（Runner 實作）

設計原則：**便宜的先跑，貴的後跑**（0 API 呼叫優先，LLM 摘要最後）。

```
工具執行完成
     ↓
[L3] tool_result_budget   → 截斷超大 tool result（0 API，sync，in-place）
     ↓
[L2] micro_compact        → 舊 tool result 替換佔位符（0 API，sync，in-place）
     ↓
[L4] 壓縮閾值檢查          → LLM 生成摘要（1 API，由 pi library 觸發）
     ↓
[應急] model:final_error  → 即使壓縮也失敗（context 已超出壓縮摘要所需空間）
```

### L3：tool_result_budget（`session-manager.ts`）

**觸發**：每次 `tool_execution_end` 事件（成功工具呼叫後）  
**條件**：最近一筆 tool result 超過 `L3_MAX_CHARS`  
**操作**：直接截斷訊息物件（in-place），原 context 立刻生效  

```
L3_MAX_CHARS = contextWindow × 3 × 0.25  （25% of context budget）
DCB 範例：70,399 × 3 × 0.25 ≈ 52,800 chars
雲端預設：16,000 chars
```

**背景**：讀取 351KB Config.json（≈ 88,000 tokens），單一 tool result
超過整個 context window（70,399 tokens），壓縮無法救援（連摘要請求也 overflow）。
L3 在工具執行後立即截斷，防止此類「單一大檔案殺死 session」的場景。

**log 範例**：
```
[WARN] l3:budget tool=read total=351600 limit=52800 truncated
```

### L2：micro_compact（`session-manager.ts`）

**觸發**：每次 `tool_execution_end` 事件（成功工具呼叫後）  
**條件**：session 中存在超過 `L2_KEEP_RECENT = 3` 筆 tool result  
**操作**：舊 tool result 內容替換為佔位符（in-place），不刪除訊息結構  

**作用**：防止多次讀取大量工具輸出導致 context 緩慢填滿。

**log 範例**：
```
[INFO] l2:micro_compact compacted=7 total=10 keepRecent=3
```

### L4：LLM 摘要壓縮（pi library 內建）

詳見下方「Library 壓縮機制（官方設計）」章節。  
L3 + L2 有效降低 context 增長速度，讓 L4 的摘要請求有足夠空間執行。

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
1. **每輪 assistant 訊息結束後**（`_checkCompaction`）
2. **下一次 `prompt()` 開始前**（library 本身主動檢查 lastAssistant）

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

### 地端小視窗模型（`agent.json` 有設定 `contextWindow`）

`reserveTokens` 的官方語意：**LLM 輸出空間**，不含系統提示（sysPrompt 已含在 `usage.input`）。

Runner 在 `session-manager.ts` 分兩步設定：

**Step 1 — `createAgentSession` 之前（保守初始值）**

```typescript
// ≤32K 模型：保留至少 contextWindow 30% + 1.85× maxTokens 取較大值
//   原因：前景 subagent 的 tool_result 最大可達數千 token，
//   需留足夠 headroom 讓 parent LLM 在 tool_result 注入後仍可完成回應
// >32K 模型：只需留輸出空間 1.2× maxTokens
const smReserveTokens = ctxWindow <= 32768
  ? Math.max(Math.ceil(smMaxTokens * 1.85), Math.floor(ctxWindow * 0.30))
  : Math.ceil(smMaxTokens * 1.2);
SettingsManager.inMemory({ compaction: { reserveTokens: smReserveTokens, keepRecentTokens: 4096 } });
```

**Step 2 — `createAgentSession` 之後，以實際 overhead 動態調整**

```typescript
// overhead = sysPrompt + tool_definitions（從第一次真實 usage.input 反推）
keepRecentTokens = max(2048, targetFill - overhead - summaryOverhead)
// 透過 applyOverheadToEntry() 更新 SettingsManager in-memory 物件
```

**Step 2 何時執行**：
- Session resume 時（`recalcOverheadFromSession`，log: `compaction:overhead:restored`）
- 每次正常輪次 done 事件後（`recalcOverheadFromSession`，log: `compaction:overhead`）
- 兩條路徑共用同一個函式，邏輯完全一致

**設計目標**：壓縮後 context ≈ threshold × 60%，剩餘 40% headroom 確保數輪後才再次壓縮。

以 `contextWindow=24576, maxTokens=4096, overhead≈8,270 tokens` 為例（overhead = sysPrompt + tool definitions）：

```
reserveTokens    = max(ceil(4096×1.85), floor(24576×0.30))
                 = max(7578, 7372) = 7,578   ← ≤32K 公式
threshold        = 24576 - 7578     = 16,998
targetFill       = floor(16998×0.6) = 10,198
keepRecentTokens = max(2048, 10198 - 8270 - 500) = max(2048, 1428) = 2,048  ← 觸碰下限

壓縮後 context  = 8270 + 500 + 2048 = 10,818（≈ 64% threshold）
headroom        = 16998 - 10818     = 6,180 tokens（可繼續 ~5-8 輪）
```

> **初始暫態**：session 初始化時 overhead 用 `sysPrompt.length/4`（≈2,141），
> `keepRecentTokens` 暫為 7,557（偏高）。首次反推出真實 overhead 後立即修正，
> log 標記 `compaction:keepRecent:updated`。

啟動時 runner log 示例：
```
compaction:tuned             ctxWindow=24576 sysPrompt=2141tok threshold=16998 keepRecent=7557
compaction:overhead:restored ctxInput=12323 msgEst=4053 overhead=8270
compaction:keepRecent:updated overhead=8270 keepRecent=2048 targetFill=10198
```

### 模型類型對應表

| 模型類型 | 代表 | `contextWindow` | 壓縮設定來源 |
|---------|------|----------------|-------------|
| 雲端大視窗 | OpenAI GPT-4o、Claude Opus、GitHub Copilot | 未設定 | Library default |
| 地端小視窗 | Ollama、vLLM、任意 OpenAI-compat | 明確設定 | Runner 動態縮放 |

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

pi 壓縮只在 `session.prompt()` **開頭**觸發（檢查上一輪結束後的 context fill）。  
在同一次 `prompt()` 呼叫內：

```
turn N:   parent LLM 決定呼叫 subagent 工具
          → subagent 在 child session 執行（不占 parent context）
          → tool_result（大輸出，5000 tokens）注入 parent context  ← 壓縮不介入
turn N+1: parent LLM 處理大 tool_result → 若超過 contextWindow → 爆炸
```

headroom 只有 6,180 tokens（估算值，中文內容因 tokenizer 低估實際更小）。  
前景 subagent 的大輸出可能單次超過此上限。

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

地端模型 context 耗盡時，LLM 以 `finish_reason: "length"` 截斷輸出——這不是 API 錯誤，library 不拋例外。Runner 在 `done` 事件附加 `truncated: true` 旗標：

```
lastAssistant.stopReason === "length"
  → done { ..., truncated: true }
  → 前台顯示警告
  → 下一輪 prompt() → library 在 _checkCompaction 偵測到 threshold 觸發壓縮後重試
```

---

## SSE 事件流

### 自動壓縮（送訊息中途觸發）

```
→ POST /sessions/:id/prompt/stream
  ← data: { type: "compaction_start", reason: "threshold" }
  ← data: { type: "compaction_end", summary: "...", tokensBefore: 22000, tokensAfter: 9800 }
  ← data: { type: "done", contextInputTokens: 9800, contextWindow: 24576 }
```

> `contextInputTokens` 在本輪有自動壓縮時使用 `tokensAfter`（估算值），
> 而非 `lastAssistant.usage.input`（那是壓縮前的舊值）。

### 手動壓縮（前台壓縮按鈕）

```
→ POST /sessions/:id/compact/stream
  ← data: { type: "compaction_start" }
  ← data: { type: "compaction_end", summary: "...", tokensBefore: 21000, tokensAfter: 9800 }
  ← data: { type: "done", contextInputTokens: 9800, contextWindow: 24576 }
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
usage.input = sysPrompt_tokens + tool_definitions_tokens + messages_tokens
```

`tool_definitions_tokens` 不在 `session.messages`，也不在 `session.systemPrompt`，
是 library 自動注入的工具 schema，main agent 約 5,000–6,000 tokens。若漏算，估算偏低 ~50%。

### 共用函式結構

```
session-manager.ts
├── recalcOverheadFromSession(entry, session, sessionId, logPrefix?)
│     找壓縮邊界後最後一筆有效 assistant，計算：
│       overhead = usage.input - estimateTokens(msgsBeforeAsst)
│     再呼叫 applyOverheadToEntry
│
├── applyOverheadToEntry(entry, overhead, sm, agentConfig, sessionId)
│     更新 entry.toolsAndSysOverhead
│     重算 keepRecentTokens = targetFill - overhead - 500
│     套用到 SettingsManager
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

重整頁面時前台呼叫此端點取得目前 context 用量：

| 情境 | 判斷方式 | 取值來源 | 精確度 |
|------|---------|----------|--------|
| **未壓縮** | `msgs[0].role !== 'compactionSummary'` | `lastAsst.usage.input` | 精確 |
| **已壓縮、尚無新回應** | 無 `timestamp > compactionTs` 的 assistant | `estimatePostCompactionTokens`（含 overhead 校準）| ~95% |
| **已壓縮、已繼續對話** | 找到 `timestamp > compactionTs` 的 assistant | `postCompactionAsst.usage.input` | 精確 |

### done 事件 contextInputTokens

| 本輪是否有壓縮 | `contextInputTokens` 來源 |
|--------------|--------------------------|
| 無壓縮 | `lastAsst.usage.input`（精確）|
| 有壓縮（threshold）| `estimatePostCompactionTokens()`（估算，LLM 不重新呼叫）|
| 有壓縮（overflow+retry）| `estimatePostCompactionTokens()`（估算，統一邏輯）|

---

## 前台互動行為

| 情境 | 前台行為 |
|------|---------|
| 自動壓縮成功 | TraceCard 立即顯示壓縮事件（tokensBefore / tokensAfter）；進度條立即更新 |
| 手動壓縮成功 | 進度條立即更新；刷新訊息列表；TraceCard 3 秒後清除 |
| 手動壓縮 `errorMessage` 含 "Already compacted" | 顯示提示：「對話已是壓縮後狀態，無需再次壓縮」|
| 其他壓縮失敗 | 顯示錯誤：`壓縮失敗：<errorMessage>` |
| 模型連線失敗（`compaction_end` 未到達）| SSE `error` 事件，顯示連線錯誤 |
| `truncated: true` | 顯示警告：「⚠️ 回應被截斷（模型 context 已滿）。請重新傳送訊息。」|

---

## 相關檔案

| 檔案 | 職責 |
|------|------|
| `container/runner/src/session-manager.ts` | `recalcOverheadFromSession`、`applyOverheadToEntry`；建立 session 時注入 `compactionSettings` |
| `container/runner/src/routes/prompt.routes.ts` | `estimatePostCompactionTokens`；攔截 `compaction_end` 計算 `tokensAfter`；stats 端點三情境邏輯 |
| `container/runner/src/controllers/prompt.controller.ts` | 處理 SSE 事件；`compaction_end` 只 log，send 由 route 負責 |
| `web/src/pages/claw/ChatPage.tsx` | 接收 SSE 事件；TraceCard；截斷警告 |
