# Ch.16 — 遠端、跨主機與 A2A

這篇說明 Agent 分散在多台主機時，請求、委派、檔案與取消如何跨主機傳遞，以及目前的安全缺口。適合部署多主機環境或排查跨主機委派的人。

對照教材：*claude-code-from-source* Ch.16 Remote。

## 本篇重點

- **判定：部分符合，安全閉環不足。**
- 本機委派：Orchestrator 直連本機 Runner。跨主機：經對方 Orchestrator（`agent.json` 的 `remoteOrchestrator`／`remoteAgentId`），**不直接打遠端 Runner**。使用者直接對話遠端 Agent 也經本機 Orchestrator 代理。
- 完成以收到終止事件為準：本機是 `done`、遠端是 `delegation_end`；缺少終止事件回 `STREAM_INCOMPLETE`。
- 跨主機的逾時政策只能比本機更嚴，不能放寬。
- 主要缺口：跨主機信任仍是整個節點共用的密鑰，且 Runner 的 shell 讀得到它。

## 設計原則（教材）

- 高頻的讀取串流與低頻的寫入請求分開，各自失敗、各自恢復。
- 去重集合要有容量上限。
- 永久性、暫時性、無法判定的失敗用不同的重連策略。
- 在可能被攻擊的容器內，秘密要縮短落地與存活時間。
- 傳輸層與 Agent 迴圈解耦。
- 重連、權杖世代與回音去重要有明確契約。

## pi 框架提供什麼

- pi 只負責單一 Session 的 Agent 迴圈；跨主機路由、轉送與認證全部由平台實作。

## 本平台怎麼用

### 拓樸

```text
使用者
  └─ HTTP／SSE → 本機 Orchestrator
                   ├─ 本機 Agent → 本機 Runner（例如 worker-a）
                   └─ 遠端 Agent → 對方 Orchestrator → 對方 Runner（例如 worker-b）
```

### 請求與委派

- 每次 prompt／委派有一個 `runId`、`parentRunId`、`traceId` 與絕對期限；Run 狀態存在磁碟。
- 委派憑證是短效 HMAC，綁定 direct Session、Agent、使用者、Run 與期限；跨 Orchestrator 轉送仍以共用密鑰 `A2A_SHARED_SECRET` 認證，並以 `X-Forwarded-User` 傳遞使用者。
- 本機與遠端使用相同的子 Session ID（由父 Session＋目標 Agent 決定）。
- 目標回報 `SESSION_BUSY` 時立即失敗，不重試。
- SSE 解析使用 `StringDecoder`，避免中文等多位元組字元在分段處損壞。

### 逾時與錯誤

- 逾時集中在 `agents/runtime-policy.json`；跨主機合併時每個欄位取較小值（`retryBaseDelayMs` 取較大值），只能縮限。
- 停止等待時間為 `cancelGraceMs` 加每一跳 1 秒（預設單跳 5 秒）。
- 錯誤碼：`TARGET_UNAVAILABLE`、`CONNECT_TIMEOUT`、`STREAM_INCOMPLETE`、`TIMEOUT`、`CANCELLED`、`INTERRUPTED`、`STOP_UNCONFIRMED`。
- 取消以 Run 為單位，遲到的取消不會影響新的 Run；停止未確認時明確回報未知狀態。

### 檔案

- 送出：當回合附件在跨主機時先上傳到目標主機的 FileService，並檢查擁有者與路徑。
- 交回：只交付 `delegate_status.artifacts` 列出的檔案（最多 8 個），經 SHA-256 驗證後存回來源 FileService。

### 刪除

- 刪除父 Session 時連同子樹一起刪除（包含其他主機上的子 Session）。
- 先標記 `deleting`，全部確認才真正刪除；否則回 202 `SESSION_DELETE_PENDING`，由背景重試。
- 父 Session 在其他主機的委派子 Session，閒置超過 `SESSION_MAX_AGE_DAYS`（預設 30）且來源主機明確回答父 Session 不存在時才移除；來源連不上時保留。

程式位置：[`src/orchestrator/a2a-router.ts`](../../src/orchestrator/a2a-router.ts)、[`src/routes/a2a.ts`](../../src/routes/a2a.ts)、[`src/routes/sessions.ts`](../../src/routes/sessions.ts)、[`container/runner/src/tools/delegate.ts`](../../container/runner/src/tools/delegate.ts)。

## 限制與待補

最高優先：

- Runner 除 `/health` 外要求共用密鑰標頭，但密鑰也在 Runner 的環境變數中，內建 shell 讀得到；Runner API 不驗證 Session 擁有者，因此可能繞過委派憑證直接呼叫 Runner。
- 跨 Orchestrator 信任是整個節點共用的密鑰；沒有每個節點的 audience、nonce／防重放，`X-Forwarded-User` 沒有簽章，可被偽造。

其次：

- 缺少時間戳、請求摘要與有上限的重放快取。
- Runner 掛載模型認證並把多個秘密放在環境變數，shell 讀得到。
- 串流沒有事件序號與續傳游標，重連可能遺失或重複事件。
- 結果的記憶體快取重啟後會遺失（Run 狀態仍在磁碟）；沒有跨節點交易或事件游標。
- Prompt 預覽或完整 provider 紀錄可能複製敏感內容。
- 跨主機附件依賴受信任的 Orchestrator 轉送；完整性檢查無法防範持有共用密鑰的惡意節點。

## 建議方向與驗收

- 保留各 Agent 的對外連接埠，但以「每個 Agent 的身分＋Session 授權」取代共用密鑰；不要以關閉連接埠代替認證設計。
- Orchestrator → Runner 使用短效簽章（JWT 或 mTLS），內容包含簽發者、audience、Agent、使用者、Session、請求、期限、nonce，並綁定請求本文摘要；接收端使用有上限的重放快取。
- SSE 事件帶 `streamId＋sequence`，支援快照與續傳。
- 背景結果持久化，傳輸只傳參照。
- 秘密由代理服務發放短效、限範圍的權杖，不整個掛載認證目錄。

驗收：

- 未驗證、過期、audience 錯誤、重放、本文遭竄改的請求全部被拒絕。
- 沒有 Agent 範圍認證的來源即使連得到 Runner 連接埠，也無法讀寫 Session 或執行工作。
- 斷線重連後事件只呈現一次，副作用至少做到冪等。
- 遠端取消能真正停止目標工作並留下最終狀態。
- 任何 Agent 都讀不到不屬於它的長效憑證。

## 相關文件

- [Ch.07 並行](07-concurrency.md)：逾時、取消與錯誤碼
- [Ch.08 子代理人](08-sub-agents.md)：委派規則與檔案交付
- [SECURITY.md](../SECURITY.md)：認證與秘密管理
- [AGENT.md](../AGENT.md)：多主機部署設定
