# 串流介面與呈現層

這篇說明 Agent 的回覆怎麼即時顯示在畫面上：後端送出哪些串流事件、前端怎麼處理，以及斷線與停止的處理。適合開發或維護 Web 介面的人。

教材 UI 的比較與後續量測見 [13-terminal-ui.md](13-terminal-ui.md)；本篇保存平台 Web 事件與實作位置。

## 本篇重點

- 後端（本 repo）以 SSE 送出串流事件；Web 前端（`web`）逐一處理並顯示文字、思考、工具、壓縮、模型重試與最終結果。
- 完成以收到終止事件（`done` 或 `error`）為準；串流中斷時前端會查詢 Run 狀態，而不是自行判定成功。
- 遠端 A2A direct 已有持久事件與 `Last-Event-ID` 續接；本機 direct 仍維持原有斷線取消語義。

## pi 框架提供什麼

- `AgentSession` 的事件：文字與思考的開始／增量／結束、工具開始／進度／結束、壓縮、自動重試等。
- 平台把 AgentSession 事件轉成 SSE 給 Web 前端。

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

### 前端處理（`web`）

- 聊天頁以 `switch` 逐一處理上述事件；回覆以 Markdown 呈現。
- 每次送出由前端產生 `runId`，並以控制逾時作為看門狗；使用者可按停止中止 Run。
- 串流出錯或中斷時，前端查詢 `GET /api/sessions/:id/runs/:runId` 取得真正的最終狀態。
- 遠端 Session 串流由 `web/src/lib/message-stream.ts` 以相同 Run、payload 與 `Last-Event-ID` 最多自動續接三次，依事件序號去重；本機串流不套用這個續接方式。
- 模型重試時顯示「模型重試 N/M」，壓縮時顯示進行中提示。
- 委派產生的子 Session 以唯讀方式顯示（「委派工作（唯讀）」）。
- WebSocket `/api/ws` 只用來顯示連線狀態，不承載對話事件。

程式位置：[`container/runner/src/routes/prompt.routes.ts`](../../container/runner/src/routes/prompt.routes.ts)、[`src/index.ts`](../../src/index.ts)；前端在 `web` repo 的 `src/pages/bot/ChatPage.tsx`。

## 相關文件

- [Agent 迴圈](05-agent-loop.md)：事件從哪裡來
- [輸入與互動](14-input-interaction.md)：使用者操作
- [ARCHITECTURE.md](../ARCHITECTURE.md)：整體資料流
