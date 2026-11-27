# 遠端、跨主機與 A2A

這篇說明 Runner 端的遠端執行、取消與信任邊界。完整對話流程圖見 [ARCHITECTURE.md](../ARCHITECTURE.md#對話流程)，Card 與 Session Extension 契約見 [A2A.md](../A2A.md)。

## 本篇重點

- 跨主機以 `a2a.cardUrl` 登錄，入口透過 A2A SDK 呼叫 Card 宣告的 A2A Server。遠端直聊要求 Session v1；本機與遠端委派皆由 Orchestrator A2A Client 發出。
- 完成以收到終止事件為準：本機 direct 是 `done`，委派為 `delegation_end`；遠端 direct 必須先確認 A2A Task 終態才回 Web `done`。不完整的遠端串流保留未知狀態，用相同 Run 續接，不重做副作用。
- 跨主機的逾時政策只能比本機更嚴，不能放寬。

## 教材對照

[教材第 16 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch16-remote.md)：教材關注遠端生命週期、雙向事件、去重與連線失敗。本平台採 A2A Task 與 Session v1，而非教材的 remote bridge；現況需依自己的 binding、grant、operation 與刪除確認契約判讀。

## pi 框架提供什麼

- pi 只負責單一 Session 的 Agent 迴圈；跨主機路由、轉送與認證全部由平台實作。

## 本平台怎麼用

### 拓樸

```text
使用者
  └─ HTTP／SSE → 本機 Orchestrator（A2A Client）
                   ├─ 本機 Agent：聊天 Prompt SSE；委派 A2A → 本機 Runner
                   └─ 遠端 Agent：讀 a2a.cardUrl → A2A → Card 宣告的 A2A Server
                                   （對方 Runner 直接公開，或對方 Orchestrator Gateway）
```

### 請求與委派

- 每次 prompt／委派有 Run 與絕對期限，委派另關聯父 Run；Run 狀態存在磁碟。
- 來源准入使用短效 capability，綁定 direct Session、Agent、使用者、Run 與期限。目標 A2A 使用服務密鑰；delegation profile 依服務認證及 forwarded user 執行，managed direct 另以 Session grant 驗證 issuer／subject、audience、context 與 scope。
- Card 宣告 delegation profile 時，委派 envelope 的目標 ID 取自 Card 的 `params.agentId`，`childSessionId` 即 A2A `contextId`；未宣告時送標準文字 Task，不保證對方的子 Session 模式與單層限制。
- 本機與遠端使用相同的子 Session ID（由父 Session＋目標 Agent 決定）。
- 目標回報 `SESSION_BUSY` 時立即失敗，不重試。
- SSE 解析使用 `StringDecoder`，避免中文等多位元組字元在分段處損壞。

managed direct 若需要從遠端繼續委派，須經目標 Gateway 建立隱藏准入索引並簽發當地 capability；Runner 直接公開的 Session Extension 不會自動產生此索引。

### 逾時與錯誤

- 逾時集中在 `agents/runtime-policy.json`；跨主機合併時每個欄位取較小值（`retryBaseDelayMs` 取較大值），只能縮限。
- 停止等待時間為 `cancelGraceMs` 加每一跳 1 秒（預設單跳 5 秒）。
- 錯誤碼：`TARGET_UNAVAILABLE`、`CONNECT_TIMEOUT`、`STREAM_INCOMPLETE`、`TIMEOUT`、`CANCELLED`、`INTERRUPTED`、`STOP_UNCONFIRMED`。
- 取消以 Run 為單位，遲到的取消不會影響新的 Run；停止未確認時明確回報未知狀態。

### 檔案

目前 cwd 為 `/agent-data/<userId>`，所有 Agent／Session 共用已驗證使用者檔案樹。AGENTS.md／Skills／工具從 `/agent-config` 載入，程式依 Dockerfile 放置；使用者交付物直接寫入共用根目錄，再以 `link_file` 取得入口下載連結。平台不建立固定分類目錄，詳見[檔案管理](../ARCHITECTURE.md#檔案管理)。

帶檔工作要求 Card 宣告相同 storageDomainId；direct 以 Session grant 固定儲存使用者，委派以短效 storageGrant 綁定同一根目錄。入口與目標分別驗證參照，A2A 不傳檔案本體。入口檔案 API 驗證登入者後讀取共用使用者檔案。

### 刪除

- 刪除父 Session 時連同子樹一起處理；先標記 `deleting`，全部確認才真正刪除，否則回 202 `SESSION_DELETE_PENDING`，由背景重試。
- 跨主機 direct 透過 Session v1 DELETE 刪除遠端 context，只有 200 `deleted` 才算完成。
- 跨主機委派 child：來源保存 Card 宣告的 delegatedDeletion 刪除 binding；遠端以 signed delegated grant 清理 context、對應主體的 Task 及 Gateway 索引。未確認時回 202 並保留重試資訊。Gateway 的閒置孤兒清理另保留為補救：超過 `SESSION_MAX_AGE_DAYS`（預設 30）且來源明確回答父 Session 不存在時才執行；來源失聯時保留。

程式位置：[`src/a2a/card.ts`](../../src/a2a/card.ts)、[`src/a2a/client.ts`](../../src/a2a/client.ts)、[`src/a2a/session-client.ts`](../../src/a2a/session-client.ts)、[`src/routes/a2a.ts`](../../src/routes/a2a.ts)、[`src/routes/sessions.ts`](../../src/routes/sessions.ts)、[`container/runner/src/tools/delegate.ts`](../../container/runner/src/tools/delegate.ts)、[`container/runner/src/a2a/server.ts`](../../container/runner/src/a2a/server.ts)。

## 後續改善與驗收

- 外部 Agent 自動發現仍待設計，不能把 list_agents 當成網路掃描或健康檢查。
- 補兩台異質實機的 SMB／A2A、失聯恢復與憑證變更驗收；目前本機 Docker 節點測試範圍見[檔案管理](../ARCHITECTURE.md#檔案管理)。

## 相關文件

- [並行](07-concurrency.md)：逾時、取消與錯誤碼
- [子代理人](08-sub-agents.md)：委派規則與檔案交付
- [SECURITY.md](../SECURITY.md)：認證與秘密管理
- [AGENT.md](../AGENT.md)：多主機部署設定
