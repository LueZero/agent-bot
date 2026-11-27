# 輸入、操作與互動狀態

這篇說明使用者的輸入（訊息、附件、停止）如何被驗證並轉成系統可處理的操作。適合開發 API 或前端互動的人。

## 本篇重點

- API 有輸入邊界：JSON 大小上限、部分 Zod 驗證、Session ID 格式檢查、訊息長度上限、Prompt Guard。

## 教材對照

[教材第 14 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch14-input-interaction.md)：教材將輸入、動作、焦點與互動狀態分開。本平台把 Web 訊息、附件、停止與串流狀態映射到 API；終端按鍵協定不直接搬進 Web，較高風險工具的核准互動仍需另設計。

## pi 框架提供什麼

- 工具參數以 TypeBox Schema 定義與驗證。
- `AgentSession` 支援送出、中止、插話（steer）、後續訊息（follow-up）。

## 本平台怎麼用

| 邊界 | 現況 |
|---|---|
| Orchestrator JSON | 請求本文上限 4 MB；部分路由以 Zod 驗證 |
| Runner Prompt | 請求本文上限 8 MB；單則訊息上限 32,000 字；Session ID 格式檢查；Prompt Guard 以正規表示式檢查注入樣式 |
| 上傳檔案 | 伺服器依副檔名決定 MIME；封鎖執行檔（415 `FILE_TYPE_BLOCKED`） |
| 工具參數 | TypeBox／pi Schema |
| 選擇 Agent | 協調者依 `AGENTS.md` 與 `list_agents` 以自然語言判斷 |
| 停止 | 前端呼叫中止 API；Runner 確認停止回 200、未確認回 202 或 409 `STOP_UNCONFIRMED` |

- SSE 事件都有 `type` 欄位，可作為前端狀態處理的輸入。
- 單則訊息估計超出模型容量時，送出前就回 `CONTEXT_EXCEEDED`，不寫入歷史（見 [模型容量](17-performance.md)）。

## 後續改善與驗收

- 通用工具核准的等待狀態、核准內容、拒絕、逾期及重連待設計；目前文字上的確認要求不等於可強制的核准流程。
- 驗收停止與對話切換期間的輸入不送錯 Session；後續快捷鍵或核准操作需遵守明確的介面狀態。

## 相關文件

- [API 層](04-api-layer.md)：API 與錯誤碼
- [工具](06-tools.md)：工具與執行邊界
- [串流介面](13-web-interface.md)：事件顯示
- [SECURITY.md](../SECURITY.md)：輸入與檔案安全
