# Ch.13 — 串流介面與呈現層

這篇說明 Agent 的回覆怎麼即時顯示在畫面上：後端送出哪些串流事件、前端怎麼處理，以及長對話與斷線時還缺什麼。適合開發或維護 Web 介面的人。

對照教材：*claude-code-from-source* Ch.13 Terminal UI（本平台沒有終端機介面，改以 Web 介面對照）。

## 本篇重點

- **判定：部分符合（前端在另一個 repo）。**
- 後端（本 repo）以 SSE 送出串流事件；Web 前端（`pi-web`）逐一處理並顯示文字、思考、工具、壓縮、模型重試與最終結果。
- 完成以收到終止事件（`done` 或 `error`）為準；串流中斷時前端會查詢 Run 狀態，而不是自行判定成功。
- 仍缺：事件重播／續傳游標、長訊息列表的虛擬化、核准對話框。

## 設計原則（教材）

- 串流畫面應只更新有變動的部分，減少重畫。
- 重複值共用、前後畫面差異比對，可控制 CPU 與記憶體回收壓力。
- 高頻路徑不必每次都走完整的反應式更新。
- 長 Session 的快取要定期清理。
- 串流中的 Markdown 要處理「語法還沒寫完」的狀態，避免版面跳動。

## pi 框架提供什麼

- `AgentSession` 的事件：文字與思考的開始／增量／結束、工具開始／進度／結束、壓縮、自動重試等。
- pi 自帶終端機介面，但本平台不使用；平台把事件轉成 SSE 給 Web 前端。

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

### 前端處理（`pi-web`）

- 聊天頁以 `switch` 逐一處理上述事件；回覆以 Markdown 呈現。
- 每次送出由前端產生 `runId`，並以控制逾時作為看門狗；使用者可按停止中止 Run。
- 串流出錯或中斷時，前端查詢 `GET /api/sessions/:id/runs/:runId` 取得真正的最終狀態。
- 模型重試時顯示「模型重試 N/M」，壓縮時顯示進行中提示。
- 委派產生的子 Session 以唯讀方式顯示（「委派工作（唯讀）」）。
- WebSocket `/api/ws` 只用來顯示連線狀態，不承載對話事件。

程式位置：[`container/runner/src/routes/prompt.routes.ts`](../../container/runner/src/routes/prompt.routes.ts)、[`src/index.ts`](../../src/index.ts)；前端在 `pi-web` repo 的 `src/pages/bot/ChatPage.tsx`。

## 限制與待補

- 事件沒有遞增序號，斷線後無法從中斷點重播或續傳，只能查 Run 最終狀態。
- 沒有正式、版本化的事件型別定義與未知事件的處理規則。
- 長對話沒有虛擬化列表；大量工具紀錄可能拖慢畫面。
- 沒有工具核准對話框，也沒有背景工作中心。
- 沒有無障礙、行動版版面與渲染效能預算的規範。

## 建議方向與驗收

- 定義版本化的 `RunEvent` 型別，並規定未知事件的退回方式。
- 每個 Run／Session 的事件帶遞增序號，提供續傳游標或快照 API。
- 最終狀態只提交一次。
- 訊息與工具紀錄使用虛擬化列表。
- 進度事件可節流，但終止、錯誤、核准事件不可遺失。

驗收：

- 斷線重連不會重複或遺失最終事件。
- 10,000 筆訊息／工具事件仍能流暢操作。
- 未完成的 Markdown 不造成大量版面跳動。
- 核准、錯誤、暫停、中止、壓縮都有可辨識的顯示狀態。
- 介面不以顯示層的權限取代 Runner 的政策。

## 相關文件

- [Ch.05 Agent 迴圈](05-agent-loop.md)：事件從哪裡來
- [Ch.14 輸入與互動](14-input-interaction.md)：使用者操作
- [ARCHITECTURE.md](../ARCHITECTURE.md)：整體資料流
