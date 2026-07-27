# Ch.13 — Streaming UI 與呈現層

教學來源：[ch13-terminal-ui.md](../claude-code-from-source/book/ch13-terminal-ui.md)

## 本章判定

**orchestration repo 內未設計。** 本專案提供 SSE/WebSocket/API transport，但沒有產品前端或 TUI；`claude-code-from-source/web` 與 `learn-claude-code/web` 是教學展示，不是操作介面。

這一章不能寫成「已符合」，也不應因不是 terminal UI 就完全省略。可轉譯為任何 Web/桌面操作介面的串流呈現要求。

## 教學原則

- Streaming UI 應減少重畫，只更新變動區域。
- 重複值 interning、前後 frame diff、damage bounds 可控制 CPU/GC。
- 高頻 hot path 不必每次經完整 reactive reconciliation。
- 長 Session 的 cache/pool 要定期清理。
- Markdown streaming 必須處理未完成語法與穩定布局。

## 現有 transport 契約

- Runner `/prompt/stream` 產生 `session_start`、progress、tool、usage、compaction、done/error 等 SSE。
- Orchestrator 維護 WebSocket connection Map、ping/pong 與 user/session/agent routing。
- Node HTTP keepalive/header timeout 為 SSE 長連線調整。
- A2A 可把 target Agent 的 progress/tool event 轉送給 parent。

配置落點：[`src/index.ts`](../../src/index.ts)、[`container/runner/src/routes/prompt.routes.ts`](../../container/runner/src/routes/prompt.routes.ts)。

## 未設計項目

- UI component/state ownership。
- SSE event reducer 與 exhaustive terminal state。
- reconnect 後 event replay/resume cursor。
- Markdown incremental rendering、virtual list、large log handling。
- tool approval dialog、background task center、compaction indicator。
- accessibility、mobile/desktop layout、render performance budget。
- UI cache/pool cleanup。

## 若另有前端 Repository

應由該 repo 建立獨立文件，並在此記錄版本及事件契約連結。至少需要：

- `RunEvent` discriminated union 與未知版本 fallback。
- 每個 run/session 的 monotonic sequence number。
- reconnect cursor 或 snapshot API。
- 最終狀態只可提交一次。
- virtualized message/tool log。
- progress event 節流，不丟失 terminal/error/approval。

## 驗收

- 斷線重連不會重複或遺失 final event。
- 10,000 筆 message/tool event 仍可流暢操作。
- 未完成 Markdown 不造成大量 layout jump。
- approval、error、paused、aborted、compaction 均有可辨識狀態。
- UI 不以顯示層 permission 取代 Runner policy。

