# 會話洞察與排行榜

## 1. 功能概述

Session Insight 功能讓使用者在完成一段 AI 對話後，觸發 AI 對整段對話（包含所有參與的多代理人）進行分析，產生結構化洞察，並可選擇公開到排行榜供所有人學習參考。

---

## 2. 整體架構

```
前端 ChatPage
  │  按下「AI 分析」
  │  SSE 串流接收進度
  ▼
POST /api/sessions/:id/analyze   ← insights.ts 路由
  │
  ├── sessionStore.getAllBySessionId()   ← 取得所有參與代理人的 SessionRecord
  │
  ▼
InsightAnalyzer.analyze()
  │
  ├── Step 1：並行取得各 Agent 對話訊息
  │     ├── 本機容器：agentEndpoint → GET runner/sessions/:id/messages
  │     └── 跨主機委派：remoteOrchestrator → GET orch/api/sessions/:id/messages
  │
  ├── Step 2：在主 Agent Runner 建立一個臨時 session
  │
  ├── Step 3：對每個 Agent 依序送出片段分析 prompt → 得到各自的 JSON 分析
  │
  ├── Step 4：送出整合 prompt（含 token 統計），得到最終 JSON
  │
  └── Finally：await 刪除臨時 session（確保清除，不 fire-and-forget）
  │
  ▼
InsightStore.upsert()   ← 存入 PostgreSQL session_insight 表
  │
  ▼
SSE 回傳 { type: 'result', data: InsightRecord }
```

---

## 3. 多代理人委派處理

### 3.1 委派類型對應

| 委派類型 | SessionRecord 欄位 | 取訊息方式 |
|---------|-------------------|-----------|
| **本機容器子代理人** | `agentEndpoint` = runner HTTP URL | 直接呼叫 runner GET messages |
| **跨主機 A2A 委派** | `remoteOrchestrator` = 遠端 Orchestrator URL | 透過 Orchestrator API 取訊息（帶 A2A Secret + X-Forwarded-User）|
| **同 Runner 多代理人** | `agentEndpoint` 相同，`agentId` 不同 | 各自用不同 sessionId 取訊息 |

### 3.2 委派鏈接力問題（A → B → C）

分析能否涵蓋完整鏈路，取決於 **每個委派節點是否在 SessionStore 建立自己的 SessionRecord**。

```
A 委派 B → sessionStore 應有 B 的 record（agentEndpoint 或 remoteOrchestrator）
B 委派 C → sessionStore 應有 C 的 record
```

**目前行為**：
- 若 B 的 record 存在 → B 的對話被分析
- 若 B 的 record 不存在（未正確寫入 sessionStore）→ `isPartial = true`，分析結果標記為「不完整」

**`isPartial` 旗標**：當 `validTranscripts.length < records.length` 時為 `true`，表示至少一個代理人的對話無法取得，分析可能不完整。

### 3.3 敏感資料保護

`formatTranscript()` 過濾規則：
- ✅ 保留：`role: user` 的完整提問（上限 4000 chars）
- ✅ 保留：`role: assistant` 的文字回應（上限 1500 chars）
- ❌ 排除：`tool_use` 區塊（含工具呼叫參數，可能有路徑、金鑰等）
- ❌ 排除：`tool_result` 區塊（含執行結果，可能有敏感輸出）

---

## 4. AI 分析 Prompt 設計

### 4.1 片段分析（per-agent）

每個代理人的對話逐字稿獨立分析，輸出 JSON：

```json
{
  "role": "此代理人在任務中扮演的角色",
  "tasks_done": ["完成的具體任務"],
  "user_prompts": ["使用者說了哪些有效的原始問法（最多 3 條）"],
  "suggested_prompts": [{ "text": "更好的問法", "why": "改進原因" }],
  "qa_patterns": [{ "situation": "遇到的情境", "approach": "應對方式" }]
}
```

### 4.2 整合分析（consolidation）

彙整所有片段分析 + **本次對話的 token / 成本統計**，輸出最終 JSON：

```json
{
  "title": "整體標題（20 字以內）",
  "summary": "完整描述（2-3 句，可包含效率評語）",
  "userPrompts": [{ "text": "有效問法（去重，最多 5 條）" }],
  "suggestedPrompts": [{ "text": "建議問法", "why": "改進說明" }],
  "qaPatterns": [{ "situation": "情境", "approach": "應對方式" }],
  "tags": ["最多 5 個標籤"],
  "agentsInvolved": ["所有參與的代理人 id"]
}
```

**整合 prompt 包含的統計資料**：
- 對話總輪數
- A2A 委派次數
- 輸入 token 合計
- 輸出 token 合計
- 估算成本（USD，本地模型顯示「不計費」）

這些統計讓 AI 能在 `summary` 中加入效率評語，例如「使用了 3 次 A2A 委派，耗用約 12K tokens 完成複雜的多步驟任務」。

---

## 5. 計分公式與排行榜邏輯

### 5.1 分數公式

```
score = a2aCount × 5 + turnCount × 1
```

設計理念：
- A2A 協作（跨代理人委派）被視為高複雜度任務，每次加 5 分
- 對話深度（輪次）每輪加 1 分
- 鼓勵深入、多代理人協作的對話

### 5.2 排行榜排序

```sql
ORDER BY score DESC, helpful_votes DESC, created_at DESC
```

相同分數時，得票多的排前；得票相同時，較新的排前。

### 5.3 狀態流程

```
建立分析 → draft（私人草稿）
               ↓（使用者選擇公開）
            public（公開到排行榜）
               ↓（使用者選擇不公開）
            private（隱藏，不顯示在榜單）
```

**注意**：一旦設為 `public` 再重新分析，狀態不會降回 `draft`（UPSERT 中的 CASE 邏輯保護）。

---

## 6. 資料庫結構

```sql
CREATE TABLE session_insight (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id      TEXT NOT NULL UNIQUE,   -- 對應 SessionRecord.sessionId
  user_id         TEXT NOT NULL,
  agents_involved TEXT[] NOT NULL,        -- 參與的代理人 id 清單
  turn_count      INT NOT NULL,           -- 所有代理人輪次加總
  a2a_count       INT NOT NULL,           -- A2A 委派次數（agents - 1）
  input_tokens    INT NOT NULL,           -- 所有代理人輸入 token 加總
  output_tokens   INT NOT NULL,           -- 所有代理人輸出 token 加總
  title           TEXT,
  summary         TEXT,
  user_prompts    JSONB NOT NULL,         -- [{ text }]
  suggested_prompts JSONB NOT NULL,       -- [{ text, why }]
  qa_patterns     JSONB NOT NULL,         -- [{ situation, approach }]
  tags            TEXT[] NOT NULL,
  is_partial      BOOLEAN NOT NULL,       -- 是否有代理人訊息無法取得
  helpful_votes   INT NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'draft', -- draft | private | public
  score           NUMERIC(10,2) NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

---

## 7. API 端點一覽

| 方法 | 路徑 | 說明 |
|------|------|------|
| `POST` | `/api/sessions/:id/analyze` | 觸發分析（**SSE 串流**，需用 `fetch + ReadableStream`，不能用 `EventSource`） |
| `GET` | `/api/sessions/:id/analyze` | 取得已存在的 insight（含 draft，使用者本人才能看） |
| `POST` | `/api/sessions/:id/analyze/publish` | 更新狀態 `{ status: 'public' | 'private' }` |
| `GET` | `/api/leaderboard` | 公開排行榜（query: `agentId`, `tag`, `limit`, `page`） |
| `POST` | `/api/leaderboard/:id/vote` | helpful +1 |

### SSE 事件格式

```
data: { "type": "progress", "message": "正在取得 3 個代理人的對話記錄..." }
data: { "type": "progress", "message": "分析 main 的對話片段（1/3）..." }
data: { "type": "result", "data": { ...InsightRecord } }
data: { "type": "error", "message": "..." }
```

---

## 8. 前端架構

| 元件 | 位置 | 功能 |
|------|------|------|
| `ChatPage.tsx` | `handleAnalyzeSession()` | 呼叫 `piSessionAnalyzeStream()`，顯示進度 Overlay，完成後開啟 `InsightModal` |
| `InsightModal` | `ChatPage.tsx` 底部 | 預覽分析結果 + 公開/私人/取消按鈕 |
| `LeaderboardPage.tsx` | `/leaderboard` | 卡片列表，前三名金/銀/銅樣式，展開看詳情 + 複製建議提問 |
| `api.piSessionAnalyzeStream()` | `web/src/lib/api.ts` | `AsyncGenerator<InsightSseEvent>`，使用 `fetch + ReadableStream` |

### 前端注意事項

- **SSE 不能用 `EventSource`**：因為需要帶 Authorization header，必須用 `fetch + ReadableStream` 手動解析 `data: ...` 行
- 複製建議提問用 `navigator.clipboard.writeText()`，複製後 1.8 秒顯示綠色「已複製」回饋
