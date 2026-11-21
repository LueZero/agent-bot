# Ch.14 — 輸入、操作與互動狀態

這篇說明使用者的輸入（訊息、附件、停止、核准）如何被驗證並轉成系統可處理的操作，以及目前缺少的核准流程。適合開發 API 或前端互動的人。

對照教材：*claude-code-from-source* Ch.14 Input & Interaction。

## 本篇重點

- **判定：部分符合（核准流程未設計）。**
- API 有輸入邊界：JSON 大小上限、部分 Zod 驗證、Session ID 格式檢查、訊息長度上限、Prompt Guard。
- 沒有統一的「使用者操作」型別，也沒有可驗證的核准（approve／deny）流程。

## 設計原則（教材）

- 原始輸入應儘早轉成有型別的操作（action）。
- 按鍵對應（資料）與處理程式分開。
- 目前所在情境（對話框、核准、編輯）決定哪個操作優先。
- 組合鍵與模式輸入用明確的狀態機。
- 保留或無效的操作在載入設定時就拒絕。
- 平台差異在對應層處理，不散落在處理程式。
- 狀態機用可辨識聯集（discriminated union）並窮舉檢查。

## pi 框架提供什麼

- 工具參數以 TypeBox Schema 定義與驗證。
- `AgentSession` 支援送出、中止、插話（steer）、後續訊息（follow-up）。
- pi 終端機介面的按鍵系統本平台不使用。

## 本平台怎麼用

| 邊界 | 現況 |
|---|---|
| Orchestrator JSON | 請求本文上限 4 MB；部分路由以 Zod 驗證 |
| Runner Prompt | 請求本文上限 8 MB；單則訊息上限 32,000 字；Session ID 格式檢查；Prompt Guard 以正規表示式檢查注入樣式 |
| 上傳檔案 | 伺服器依副檔名決定 MIME；封鎖執行檔（415 `FILE_TYPE_BLOCKED`） |
| 工具參數 | TypeBox／pi Schema |
| 選擇 Agent | 協調者依 `AGENTS.md` 與 `list_agents` 以自然語言判斷 |
| 停止 | 前端呼叫中止 API；Runner 確認停止回 200、未確認回 202 或 409 `STOP_UNCONFIRMED` |
| 核准 | 尚無程式化的操作與憑證 |

- SSE 事件都有 `type` 欄位，可作為前端狀態處理的輸入。
- 單則訊息估計超出模型容量時，送出前就回 `CONTEXT_EXCEEDED`，不寫入歷史（見 [Ch.17](17-performance.md)）。

## 限制與待補

- API Schema 沒有集中管理與版本化。
- Prompt Guard 是正規表示式，會有誤判與漏判，不能當成授權機制。
- 沒有 `UserAction` 聯集型別（送出、中止、插話、後續、核准、拒絕、續行）。
- 沒有核准情境與狀態機，介面可能重送或核准到錯誤的操作。
- WebSocket 訊息的 Schema、序號與確認／重播沒有定義（目前只用於連線狀態）。
- 協調者的澄清與確認只靠自然語言，不是可驗證的操作。

## 建議方向與驗收

```ts
type UserAction =
  | { type: "prompt.submit"; sessionId; requestId; text; attachments }
  | { type: "run.abort"; sessionId; runId }
  | { type: "run.steer"; sessionId; runId; text }
  | { type: "approval.decide"; approvalId; decision: "allow" | "deny"; digest }
  | { type: "background.inspect"; runId };
```

每個操作都先做 Schema 驗證、擁有者驗證與冪等驗證，再交給處理程式。

驗收：

- 重送同一個請求／操作不會重複產生副作用。
- 核准對話框開啟時，送出、插話等衝突操作有明確處理方式。
- 未知的操作或版本會被安全拒絕。
- 每個操作都能追蹤到使用者、Session、Run 與請求。
- 前端按鈕不會直接組出任意的 Runner URL。

## 相關文件

- [Ch.04 API 層](04-api-layer.md)：API 與錯誤碼
- [Ch.06 工具](06-tools.md)：權限與核准
- [Ch.13 串流介面](13-terminal-ui.md)：事件顯示
- [SECURITY.md](../SECURITY.md)：輸入與檔案安全
