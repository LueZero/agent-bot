# Ch.14 — Input、Action 與互動狀態

教學來源：[ch14-input-interaction.md](../claude-code-from-source/book/ch14-input-interaction.md)

## 本章判定

**orchestration repo 內未設計。** API 有 JSON/Zod/Prompt Guard 等輸入邊界，但沒有 UI keybinding、modal interaction 或 context-aware action system。應保留此章作未來前端與 approval UX 的契約。

## 教學原則

- 原始輸入應儘早轉為 typed action。
- Binding（資料）與 handler（程式）分離。
- Context 是一級概念，dialog/approval/editor 等模式決定 action 優先序。
- chord/modal input 使用明確 state machine。
- 保留鍵／不可用 action 在設定載入時就拒絕。
- 平台差異在 binding 層解決，不散落於 handler。
- State machine 使用 discriminated union 與 exhaustive checks。

## 現有輸入層

| 邊界 | 現況 |
|---|---|
| Orchestrator JSON | Express limit、部分 Zod schema |
| Runner Prompt | 8 MB JSON limit、32K message limit、regex Prompt Guard |
| Tool input | TypeBox/pi schema |
| Agent routing | coordinator Skill 的自然語言判斷 |
| Approval input | 尚無程式化 action/token |

## 符合項目

- 部分 API 路由已用 Zod 將 JSON 轉成 typed DTO。
- Tool args 有 schema。
- Prompt 有長度限制與 injection pattern 檢查。
- SSE event 已有 type 欄位，可成為前端 action reducer 輸入。

## 需補強／未設計

- API schema 沒有集中版本化；Session ID 仍只是任意 string。
- Prompt Guard regex 會有 false positive/false negative，不能當 authorization。
- 沒有 `UserAction` union：submit、abort、steer、follow-up、approve、deny、resume。
- 沒有 approval context/state machine，容易讓 UI 重送或核准錯誤操作。
- WebSocket message schema、sequence、ack/replay 契約未文件化。
- Attachments 與 Prompt 的 ownership/context binding 需在 typed boundary 驗證。
- Reference coordinator 的澄清／確認只靠自然語言格式，不是可驗證 action。

## 建議 Action 模型

```ts
type UserAction =
  | { type: "prompt.submit"; sessionId; requestId; text; attachments }
  | { type: "run.abort"; sessionId; runId }
  | { type: "run.steer"; sessionId; runId; text }
  | { type: "approval.decide"; approvalId; decision: "allow" | "deny"; digest }
  | { type: "background.inspect"; runId };
```

所有 Action 必須 schema validate、ownership validate、idempotency validate，再交給 handler。

## 驗收

- 重送同 request/action 不會重複產生副作用。
- Approval dialog 開啟時，submit/steer 等衝突 action 有明確處理。
- 未知 action/version 被安全拒絕。
- 每個 action 都能追蹤 user/session/run/request。
- 前端快捷鍵或按鈕不直接組裝任意 Runner URL。
