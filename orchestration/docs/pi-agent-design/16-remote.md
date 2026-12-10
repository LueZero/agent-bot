# 遠端、跨主機與 A2A

這篇說明 Runner 端的遠端執行、取消與信任邊界。完整對話流程圖見 [ARCHITECTURE.md](../ARCHITECTURE.md#對話流程)，Card 與 Session Extension 契約見 [A2A.md](../A2A.md)。

## 本篇重點

- 一個中央 Orchestrator 透過 A2A SDK 呼叫登錄在 `a2a.cardUrl` 的服務。遠端直聊與所有委派都走 A2A；本機直聊保留 Prompt SSE。
- 普通服務可直接回覆 Message 或 Task。只有受管 Session v1 才能按原 operation 重新連到同一份工作；普通服務的結果不明時不重送。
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
                                   （受管 Runner 或獨立服務）
```

### 請求與委派

- 每次 prompt／委派有 Run 與絕對期限，委派另關聯父 Run；Run 狀態存在磁碟。
- 來源准入使用短效 capability，綁定 direct Session、Agent、使用者、Run 與期限。受管目標使用服務密鑰，managed direct 另驗證 Session grant。以 `a2a.auth: "none"` 登錄的獨立服務不會收到平台密鑰或會員標頭。
- 平台委派 envelope 的目標 ID 取自 Card 的 `params.agentId`，`childSessionId` 即 A2A `contextId`。獨立服務使用標準 Message／Task，能依 Card 的輸入與輸出格式處理文字和檔案；平台不保證其內部採用子 Session 或單層委派。
- 中央依父 Session＋目標 alias 建立本地 child 識別；獨立服務的遠端 context 則由對方分配。
- 目標回報 `SESSION_BUSY` 時立即失敗，不重試。
- SSE 解析使用 `StringDecoder`，避免中文等多位元組字元在分段處損壞。

受管 Runner 可直接公開 Card 與 Session v1；如需在 direct 模式繼續委派，其 `ORCHESTRATOR_URL` 必須連回同一中央 Orchestrator，且中央 alias 政策允許、該 Run 有效並啟用了對應工具。普通 Card 的直聊不會獲得平台委派權。

### 逾時與錯誤

- 逾時集中在 `agents/runtime-policy.json`；跨主機合併時每個欄位取較小值（`retryBaseDelayMs` 取較大值），只能縮限。
- 停止等待時間為 `cancelGraceMs` 加每一跳 1 秒（預設單跳 5 秒）。
- 錯誤碼：`TARGET_UNAVAILABLE`、`CONNECT_TIMEOUT`、`STREAM_INCOMPLETE`、`TIMEOUT`、`CANCELLED`、`INTERRUPTED`、`STOP_UNCONFIRMED`。
- 取消以 Run 為單位，遲到的取消不會影響新的 Run；停止未確認時明確回報未知狀態。

### 檔案

- **受管 Runner**：共用檔案要求相同的 SMB 與 `storageDomainId`。direct 用 Session grant 固定儲存使用者，委派用短效 storageGrant 綁定使用者根目錄；目標驗證參照並讀取原檔，不重新下載。
- **獨立服務**：不要求共用目錄。來源以標準 URL Part 送出附件，驗證回覆的檔案 Part 後匯入使用者檔案區，供本人從入口下載。完整契約及限制見 [A2A 附件傳遞](../A2A.md#附件傳遞)。

### 刪除

- 刪除父 Session 時連同子樹一起處理；先標記 `deleting`，全部確認才真正刪除，否則回 202 `SESSION_DELETE_PENDING`，由背景重試。
- 受管 direct 透過 Session v1 DELETE 刪除遠端 context，只有 200 `deleted` 才算完成。若是普通 Card direct，刪除本地記錄不等於刪除對方保有的資料。
- 受管委派 child：中央保存 Card 宣告的 `delegatedDeletion` 刪除 binding；受管 Runner 以簽章 grant 驗證主體，只清理對應 context 與 Task。未確認的清理保留重試資訊。

程式位置：[`src/a2a/card.ts`](../../src/a2a/card.ts)、[`src/a2a/client.ts`](../../src/a2a/client.ts)、[`src/a2a/session-client.ts`](../../src/a2a/session-client.ts)、[`src/routes/a2a.ts`](../../src/routes/a2a.ts)、[`src/routes/sessions.ts`](../../src/routes/sessions.ts)、[`container/runner/src/tools/delegate.ts`](../../container/runner/src/tools/delegate.ts)、[`container/runner/src/a2a/server.ts`](../../container/runner/src/a2a/server.ts)。

## 後續改善與驗收

- 外部 Agent 自動發現仍待設計，不能把 list_agents 當成網路掃描或健康檢查。
- 補兩台異質實機的 SMB／A2A、失聯恢復與憑證變更驗收；目前本機 Docker 節點測試範圍見[檔案管理](../ARCHITECTURE.md#檔案管理)。

## 相關文件

- [並行](07-concurrency.md)：逾時、取消與錯誤碼
- [子代理人](08-sub-agents.md)：委派規則與檔案交付
- [SECURITY.md](../SECURITY.md)：認證與秘密管理
- [AGENT.md](../AGENT.md)：多主機部署設定
