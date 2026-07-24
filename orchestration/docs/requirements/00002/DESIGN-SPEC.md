# 需求 00002 設計規格書

> 版本：2026-07-24 rev.8
> 日期：2026-07-24
> 狀態：需求 1–4 已實作；客製 Agent 映像須重建後各自進行整合驗收

## 1. 設計範圍

本規格改善 Runner 與 Web 對 Pi Agent 執行過程的保存、串流、歷史重播、公開進度、最終回答保證，以及前台重新載入後的 context／執行統計還原。

硬性限制：

- 不修改 `orchestration/pi/packages`。
- 不另建第二套執行紀錄資料庫。
- 不改變既有委派串流協議。
- 不將子 Agent 的完整內部推理複製到 Main Agent。
- 不建立固定工程階段狀態機。

## 2. 核心設計決策

| 項目 | 決策 |
|---|---|
| 完整紀錄來源 | 每個 Agent 自身的 Pi session JSONL |
| `reasoning_content` | 沿用 Provider 至 Pi `thinking` block 的正規化 |
| 歷史傳輸 | Runner 回傳 Pi-native 語意的結構化 entries/blocks |
| 即時與歷史 UI | 使用同一個 block renderer |
| 委派 | Main 維持現有精簡進度；子 Agent 在自己的紀錄完整呈現 |
| 公開進度 | 以輕量 response policy 引導 Assistant 產生可見 text |
| Response extension | 公開進度 guidance 與 final response guard 分開負責 |
| Final 判定 | 最後一次工具活動後必須存在非空白 Assistant text；先前 commentary 不算 final |
| Runtime 狀態 | 只保存可客觀判斷的 response facts |
| 頁面重新載入 | 由 stats API 從 Pi session 客觀重建，不依賴新的模型回合 |
| Context compaction | 維持 Pi 原生文字 summary、cut point 與 recent messages |
| Pi 的角色 | 提供公開 Extension API 與原始 agent loop |
| Pi 上游修改 | 禁止 |
| Final 保證 | Runner 檢查可顯示 final，必要時執行一次受控補答 |

### 2.1 需求追溯

| 需求文件 | 設計章節 | 一致性結論 |
|---|---|---|
| 需求 1：完整執行紀錄與前台一致呈現 | 第 4 章 | DTO、block、穩定 ID、委派邊界與共用 renderer 均已實作 |
| 需求 2：公開處理進度與結果分流 | 第 5 章 | Commentary 事件分類與 public progress extension 已實作 |
| 需求 3：可顯示的最終回答 | 第 6 章 | 工具邊界判定、一次 finalization、工具阻擋與 structured failure 已實作 |
| 需求 4：reload 還原 context 與執行統計 | 第 7 章 | Stats 語意、資料來源、UI 與原生 compaction 邊界一致 |

### 2.2 MVC 與責任邊界

Runner：

```text
Route / Controller
  ├─ session.routes.ts：HTTP 輸入、狀態碼與回應
  └─ prompt.controller.ts：Pi 即時事件轉為 transport events
          ↓
Service / Policy
  ├─ session-history.service.ts：讀取及投影 Pi JSONL
  ├─ session-activity.service.ts：計算 active context 與最近 prompt 統計
  └─ response-policy/
       ├─ public-progress-extension.ts：只掛載公開進度 guidance
       ├─ final-response-guard-extension.ts：final 判定、一次補答與工具阻擋
       ├─ response-policy.ts：公開回應與補答文字內容
       ├─ response-run-state.ts：單次回合的客觀 facts
       └─ response-finalizer.ts：empty final failure 判定
          ↓
Model
  ├─ session-history.model.ts：History DTO
  └─ session-activity.model.ts：Stats DTO
```

Web：

```text
api.ts：Transport DTO
  → ChatPage.tsx：頁面狀態與串流協調
    → AgentExecutionBlocks.tsx：thinking/toolCall/toolResult 呈現
```

Route 不解析 JSONL，React component 不推導後端資料格式，response extension 不執行 HTTP 或 UI 操作。公開進度與 final guard 已拆成兩個獨立 ExtensionFactory。

## 3. 現況缺口

### 3.1 保存資料存在，但歷史投影遺失

Pi JSONL 可包含 Assistant `thinking`、Assistant `text`、Assistant `toolCall` 與 `toolResult`。Runner 歷史路由原本只保留 user/assistant，再透過 `extractText()` 取得 `text`，因此其餘 block 沒有送到前台。

### 3.2 即時呈現與重新載入使用不同資料模型

Prompt controller 已串流 thinking 與部分工具事件；Web 端也能暫存 trace。但重新載入時使用壓平的歷史訊息，無法還原原畫面。

### 3.3 內部推理不能取代公開處理說明

Thinking 適合除錯與稽核；使用者真正需要的是簡短、穩定的進度文字與可驗證結果。

### 3.4 Empty 判定條件不足

若模型有非零 usage 或完成工具呼叫，但沒有 final text，原有判斷可能不會進入補答流程。

### 3.5 前台重新載入只還原 token，未還原活動統計

Runner 的 `done.taskBudget` 可在即時回合顯示工具及回合數，但資料只存在 SSE 與 React state。重新載入頁面時，Web 只呼叫 stats API 還原 `contextUsage`，因此工具次數、工具錯誤與上一輪回合數消失。這些數值可直接從 Pi session messages／JSONL 計算，不需要透過提示詞詢問模型。

## 4. 需求 1：完整紀錄與一致呈現

### 4.1 歷史資料模型

Runner 歷史 API 回傳結構化 entry：

```ts
type HistoryEntry =
  | {
      id: string;
      sequence: number;
      role: "user";
      content: string;
      blocks: HistoryContentBlock[];
      timestamp?: string;
    }
  | {
      id: string;
      sequence: number;
      role: "assistant";
      content: string;
      blocks: HistoryContentBlock[];
      presentation: "commentary" | "final" | "execution";
      timestamp?: string;
    }
  | {
      id: string;
      sequence: number;
      role: "toolResult";
      toolCallId: string;
      toolName: string;
      content: string;
      blocks: HistoryContentBlock[];
      isError: boolean;
      timestamp?: string;
    };

type HistoryContentBlock =
  | {
      type: "thinking";
      contentIndex: number;
      thinking: string;
      thinkingSignature?: string;
    }
  | {
      type: "text";
      contentIndex: number;
      text: string;
    }
  | {
      type: "toolCall";
      contentIndex: number;
      toolCallId: string;
      toolName: string;
      arguments: unknown;
    };
```

DTO 保留 Pi SDK block 語意，並補上 `contentIndex`、穩定 entry ID、sequence 與 presentation。`content` 僅作文字相容欄位，不取代 blocks。

### 4.2 `reasoning_content` 處理

```text
模型 reasoning_content
  → Pi Provider adapter
  → assistant content[type="thinking"]
  → Pi JSONL
  → Runner history DTO
  → Web thinking block
```

不另外在 session 中複製一份 `reasoning_content`。驗收重點是內容與順序不遺失，而非原始欄位名稱相同。

### 4.3 穩定識別與關聯

- Entry ID：優先使用 Pi session entry ID。
- Sequence：使用 JSONL 中的既有順序或讀取索引。
- Content block：使用 `entryId + contentIndex`。
- 工具關聯：以 `toolCallId` 關聯 toolCall 與 toolResult。
- 即時事件若尚無 entry ID，使用 run-local ID；持久化後由前台以結構識別資訊合併。

不得只靠文字內容去重，避免相同進度文字被錯誤合併。

### 4.4 即時事件與前台重播

沿用並補足關聯資訊：

- `thinking_start`、`thinking_delta`、`thinking_end`
- `text_start`、`text_delta`、`text_end`
- `tool_start`、`tool_progress`、`tool_end`
- `message_end`、`agent_end`、`done`

同一個 renderer 接受即時事件組成的 blocks 與 History API 的持久化 blocks。

呈現原則：

- 歷史 Thinking 預設收合；即時且仍在產生的 Thinking 暫時展開，完成後可收合。
- Tool call 顯示名稱、狀態與參數摘要；完整參數保留並預設收合。
- Tool result 顯示成功或失敗；完整結果保留並預設收合，不可因內容較長而丟棄。
- Assistant text 依 block 原順序顯示。
- Commentary 與 final 可使用不同排版，但配色應與一般 Assistant 對談一致。
- 折疊工具列維持透明背景，避免形成空白訊息卡。

### 4.5 委派處理

```text
同一 sessionId
  ├─ Main agentId：Main 自身 JSONL 與精簡委派進度
  └─ Target agentId：Target 自身完整 JSONL
```

- Main 的 `delegate_agent` 串流與結果呈現不改。
- Main 不接收 Target 的完整 reasoning。
- Target history endpoint 以 Target `agentId` 讀取其 Pi JSONL。
- 使用者切換 Target 後，透過相同 block renderer 查看完整紀錄。

本次不新增跨 Agent trace 複製或新的委派事件協議。

## 5. 需求 2：公開處理進度與結果分流

### 5.1 訊息分類

在一個 Assistant message 中：

- `text` 後續接有 `toolCall`：該 text 為 commentary。
- 只有完成性 `text` 且本輪不再呼叫工具：該 text 為 final。
- `thinking` 永遠不是 commentary 或 final。
- `toolResult` 不是 Assistant final。

分類由事件結構與 run 邊界決定，不靠自然語言關鍵字猜測。

### 5.2 公開進度產生規則

輕量 response policy 在適用時提醒模型：

- 有意義的工具批次前，簡述準備檢查或執行的內容與原因。
- 取得關鍵證據、完成修改或遭遇錯誤後，簡述發現與下一步。
- 只報告實際執行的驗證，不從工具名稱推測成功。
- 公開內容不得暴露隱藏 chain-of-thought。
- 任務結束時輸出非空白 final。

以下情況不強制 commentary：

- 短問答。
- 單一、低延遲的唯讀操作。
- 已有充分可信內容可直接回答。

此政策不維護工程 phase、不強迫固定步驟，也不控制 Pi 的工具迴圈。

### 5.3 Extension 責任

公開進度與 final 保證分成兩個 extension：

```text
public-progress-extension
  └─ before_agent_start：加入精簡 commentary guidance

final-response-guard-extension
  ├─ agent_end：判斷最後一次工具活動後是否有 final text
  ├─ 無 final：排入一次隱藏 finalization
  └─ tool_call：finalization 期間阻擋新工具
```

公開進度 extension 不判斷任務是否完成；final guard 不加入一般工具進度文案。兩者均略過 delegated handoff 中不應由 Main 額外產生的回應。

### 5.4 Runtime facts

單次 prompt 只保存 response policy 所需的客觀狀態：

```ts
interface ResponseRunState {
  delegatedRun: boolean;
  displayableFinalObserved: boolean;
  finalizationAttempted: boolean;
}
```

`displayableFinalObserved` 只能由完整 run 的事件順序判定，不能在看到任意 Assistant text 時立即設為 `true`。

`taskMode`、`verificationExpected` 與既有 loop guard 狀態仍留在 `PromptRunState`，分別用於回應策略、專案查證提醒及防止重複失敗；它們不構成工作流階段。

### 5.5 前台狀態

- `thinking`：內部推理，可收合。
- `commentary`：公開進度，正常可見。
- `tool`：工具名稱、執行中、成功或失敗。
- `final`：最終結果。

Commentary 與 final 均是 Assistant text；差異是事件位置與用途，不是另一種 Provider role。

## 6. 需求 3：Final Answer 保證

### 6.1 可顯示 Final 判定

```ts
const lastToolBoundary = findLastToolCallOrResult(messages);
const hasDisplayableFinal = messages
  .slice(lastToolBoundary + 1)
  .some(message =>
    message.role === "assistant" &&
    message.content.some(
      block => block.type === "text" && block.text.trim().length > 0
    )
  );
```

以下都不能單獨視為 final：

- 非零 token usage。
- thinking。
- toolCall。
- toolResult。
- 空白 text。
- 最後一次工具呼叫／結果之前的 commentary text。

沒有工具時，最新非空白 Assistant text 可視為 final。有工具時，必須在最後一次工具活動之後另有非空白 Assistant text。此判定應集中在可單元測試的純函式，不靠文句關鍵字。

### 6.2 Finalization 流程

```text
agent_end
  → 最後一次工具活動後有可顯示 final：正常完成
  → 委派回合：沿用既有 handoff
  → 無 final 且未補答：排入一次隱藏、禁止工具的 finalization
  → 補答有文字：完成
  → 仍無文字：回傳 structured failure
```

Finalization prompt 要求：

1. 不再呼叫工具。
2. 說明完成事項。
3. 只說明實際執行的驗證結果。
4. 說明錯誤、未完成項目與限制。

Finalization 只允許一次。補答回合中的 `tool_call` 必須由 final guard 阻擋；公開進度 extension 不參與此流程。

### 6.3 錯誤格式

```ts
interface EmptyFinalFailure {
  code: "EMPTY_FINAL_RESPONSE";
  message: string;
  finalization: {
    attempted: boolean;
  };
}
```

錯誤只回報可證明的 finalization fact，不回傳推測的工作階段、修改狀態或驗證結果。前台應顯示具體錯誤，避免只顯示 `Sorry, no response was returned.`。

## 7. 需求 4：前台重新載入狀態還原

### 7.1 設計原則

- 不把頁面 reload 問題交給模型處理。
- Pi session JSONL 與 `session.messages` 仍是唯一資料來源。
- 不建立新的 activity persistence；stats 為讀取時衍生資料。
- 即時 SSE 提供當輪 runtime facts；stats API 負責重新載入後的 rehydration。
- Pi compaction 維持原生文字 summary，不掛載客製 compaction extension。

### 7.2 統計語意

```ts
interface SessionActivityStats {
  activeContextActivity: {
    messageCount: number;
    assistantCount: number;
    toolCallCount: number;
    toolResultCount: number;
    toolErrorCount: number;
  };
  lastPromptActivity: {
    turns: number;
    toolCalls: number;
    toolResults: number;
    toolErrors: number;
    maxTurns: number;
    maxToolCalls: number;
  } | null;
}
```

Stats response 同時保留既有 `contextUsage`，並增加：

```ts
interface ContextBudget {
  reservedTokens: number;
  usableTokens: number;
}
```

因此頁面 reload 後，token fill、斜線保留區與活動統計可由同一端點一起還原。

`activeContextActivity` 以 `session.messages` 計算，代表模型下一輪實際會看到的 context。若 Pi 已 compaction，被摘要取代的舊 tool calls 不列入此數值。

`lastPromptActivity` 以目前 JSONL active branch 中最後一筆 user message 為邊界，計算其後實際保存的 assistant 及 tool result。它代表最近一輪，不是整個 session 累計值。

計數規則：

- `turns`／`assistantCount`：Assistant message 數。
- `toolCalls`：Assistant content 中 `type: "toolCall"` block 數。
- `toolResults`：`role: "toolResult"` message 數。
- `toolErrors`：`toolResult.isError === true` 數。
- `maxTurns`、`maxToolCalls`：直接取用 Runner `LOOP_POLICY`。

### 7.3 Runner MVC

```text
GET /sessions/:sessionId/stats
  → prompt.routes.ts
  → session-activity.service.ts
       ├─ summarizeActiveContext(session.messages)
       └─ summarizeLastPrompt(JsonlSessionManager.getBranch())
  → SessionStatsResponse
```

Route 只負責取得 session、context token 與組合 response。Block 掃描、prompt 邊界及計數邏輯集中在 service，DTO 放在 model。

若 session 檔案不存在或 active branch 沒有 user message：

- active context 仍可回傳零計數。
- `lastPromptActivity` 回傳 `null`。
- 不以 `0 / max` 偽裝成已執行 prompt。

### 7.4 前台 rehydration

```text
使用者重新整理頁面／切換 session
  → Promise.all
       ├─ GET messages
       └─ GET stats
  → 還原對話 blocks
  → 還原 context token bar
  → 還原 activeContextActivity
  → 還原 lastPromptActivity
```

新 prompt 開始時可清除上一輪顯示，避免把舊數值誤認為目前執行。收到 `done.taskBudget` 後先顯示精確 runtime 數值，再刷新 stats 取得工具錯誤與 active context 統計。

手動 compaction 完成後也刷新 stats；只更新 token 與 active context 計數，不增加 checkpoint 卡片或自訂 summary contract。

### 7.5 UI

Context bar 下方分兩列：

```text
目前上下文：18 訊息 · 6 工具 · 1 失敗
上一輪：工具 3 / 140 · 回合 4 / 100
```

顯示規則：

- `activeContextActivity` 一律標示「目前上下文」。
- `lastPromptActivity` 一律標示「上一輪」。
- 工具錯誤為零時可省略「失敗」文字。
- `lastPromptActivity === null` 時不顯示上一輪。
- policy pause 的 continuation 按鈕仍只根據即時 SSE 的 `stopReason` 顯示；reload 衍生資料不得猜測 policy abort reason。

### 7.6 Compaction 邊界

本需求不變更手動或自動 compaction：

- 手動仍呼叫 `session.compact(customInstructions)`。
- 自動仍由 Pi threshold／overflow 判定。
- Pi 仍負責 summary、cut point、`firstKeptEntryId`、recent messages 與 JSONL。
- Runner 保留既有 `tokensBefore`／`tokensAfter` SSE 與 token bar 更新。
- 不使用 `session_before_compact` 客製摘要，不增加 checkpoint validator 或 compaction History role。

## 8. 實作對照

### Runner

1. `src/models/session-history.model.ts`
   - 定義結構化 History DTO。
2. `src/services/session-history.service.ts`
   - 讀取 Pi JSONL，保留 text、thinking、toolCall、toolResult。
3. `src/routes/session.routes.ts`
   - 只處理 HTTP，委派 history service。
4. `src/controllers/prompt.controller.ts`
   - 串流補上 runId、blockId、contentIndex、toolCallId 與完整 tool result。
5. `src/runtime-policy.ts`
   - 建立單次 `PromptRunState.response`。
6. `src/response-policy/public-progress-extension.ts`
   - 只在 `before_agent_start` 加入需求 2 的公開進度 guidance。
7. `src/response-policy/final-response-guard-extension.ts`
   - 依最後工具邊界判斷 final、受控補答一次並阻擋補答工具。
8. `src/response-policy/response-policy.ts`、`response-run-state.ts`、`response-finalizer.ts`
   - 定義文字政策、客觀 run facts 與 `EMPTY_FINAL_RESPONSE`。
9. `src/session-manager.ts`
   - 透過 Pi 公開 `extensionFactories` 掛載兩個 response extensions。
10. `src/routes/prompt.routes.ts`
   - 在同步與串流端點回傳 `EMPTY_FINAL_RESPONSE` structured failure。
11. `src/models/session-activity.model.ts`
   - 定義 active context、last prompt 與 stats response DTO。
12. `src/services/session-activity.service.ts`
   - 從 `session.messages` 與 JSONL active branch 計算客觀活動統計。
13. `src/routes/prompt.routes.ts`
   - Stats endpoint 組合 context usage 與 activity；不解析 content blocks。

### Web

1. `src/lib/api.ts` 支援結構化歷史與 Session stats DTO。
2. `src/pages/claw/ChatPage.tsx` 負責頁面狀態、串流協調與重新載入。
3. `src/components/claw/AgentExecutionBlocks.tsx` 是即時與歷史共用 renderer，依原始順序呈現 commentary/final text、thinking、tool call/result。
4. Session/Agent 切換時，從對應 Agent 的 history endpoint 完整重建畫面。
5. 頁面 reload、prompt 完成與手動 compaction 完成後刷新 stats。

## 9. 測試矩陣

| 類別 | 案例 | 預期 |
|---|---|---|
| 歷史 | assistant thinking + text | 重載後內容與順序相同 |
| 歷史 | assistant toolCall + toolResult | 呼叫與結果正確關聯 |
| 歷史 | 多輪、多工具 | 依 entry/block sequence 重播 |
| 即時一致性 | 串流後重新載入 | 畫面語意一致且不重複 |
| Reasoning | raw reasoning_content 經 adapter | 以 thinking block 保存及呈現 |
| 工具錯誤 | toolResult `isError=true` | 前台顯示失敗與完整可展開內容 |
| 委派 | Main 呼叫 Target | Main 現有串流行為不變 |
| 委派歷史 | 切換 Target agentId | 顯示 Target 自身完整紀錄 |
| Commentary | text 後接 toolCall | 分類為公開進度 |
| Final | 完成性 text、無後續工具 | 分類為 final |
| Final 邊界 | commentary 後接 toolCall，工具後無 text | 不把 commentary 當 final；觸發一次 finalization |
| Final 邊界 | commentary、toolCall/toolResult、final text | 視為已有 final，不重複補答 |
| 回應政策 | 短問答 | 可直接回答，不插入固定階段 |
| 回應政策 | 工具任務 | 提示精簡公開進度，不控制工具迴圈 |
| Empty final | 有 usage、無 text | 觸發一次 finalization |
| Finalization | 補答嘗試呼叫工具 | 工具呼叫被阻擋 |
| Finalization | 補答仍無 text | 回傳 `EMPTY_FINAL_RESPONSE` |
| 委派回歸 | delegated run 無 Main final | 不額外補答 |
| Stats | 空 session | `lastPromptActivity=null` |
| Stats | 一輪含三個 toolCall | 上一輪工具數為 3 |
| Stats | toolResult error | tool result 與 error 分別正確計數 |
| Stats | 多輪 session | 只計算最後一筆 user message 之後的上一輪統計 |
| Stats | active context | 計數與 `session.messages` 內容一致 |
| Reload | F5／切換 session | 不送提示詞即可還原 token、active context 與上一輪 |
| Reload | 切換 Target agentId | 不混入 Main 或其他 Agent 統計 |
| 即時 | 收到 `done.taskBudget` | 先顯示 runtime 精確工具／回合數 |
| 即時後 | prompt 完成刷新 stats | 補上工具錯誤與 active context 統計 |
| Compaction | 手動／自動 | Pi 原生文字 summary 行為不變 |
| Compaction 後 | stats 刷新 | token 與 active context 統計更新 |

## 10. 實作與驗收狀態

- 完整紀錄與歷史重播：History DTO、穩定 entry/block ID、完整 blocks 與即時／歷史共用 `AgentExecutionBlocks` 已完成。
- 公開進度與結果分流：`public-progress-extension` 獨立掛載 guidance；commentary／final 依 text 與後續工具事件位置分類。
- Finalization：`final-response-guard-extension` 只承擔最後工具邊界判定、一次受控補答與補答工具阻擋；失敗回傳 `EMPTY_FINAL_RESPONSE`。
- 前台 reload 狀態還原：activity service、stats DTO、Web rehydration 與單元測試已完成。
- 自動驗證：Runner build 與 4 個 Node tests 覆蓋 History 投影、穩定 ID、工具關聯、final 工具邊界、一次補答及 extension 責任分離；Web typecheck/build 覆蓋共用 renderer 整合。
- 部署驗收：每個客製 Agent Dockerfile 都會在 build 時複製 `nanoclaw-pi-base`，因此基底更新後須重建該 Agent 映像，再驗收即時／F5／Agent 切換。
