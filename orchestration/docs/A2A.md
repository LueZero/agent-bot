# A2A 核心設計

本文件集中說明 Agent Bot 的 A2A 路由、能力宣告、委派與遠端對話契約。完整對話流程、對話管理及檔案管理見 [ARCHITECTURE.md](ARCHITECTURE.md)；代理人內部機制見 [pi-agent-design/README.md](pi-agent-design/README.md)。

## 目錄

- [角色與呼叫路徑](#角色與呼叫路徑)
- [Catalog、Card 與 Skills](#catalogcard-與-skills)
- [能力與擴充](#能力與擴充)
- [委派核心流程](#委派核心流程)
- [遠端對話管理](#遠端對話管理)
- [認證與相容性](#認證與相容性)
- [共用檔案參照](#共用檔案參照)
- [實作與驗證入口](#實作與驗證入口)

## 角色與呼叫路徑

```mermaid
flowchart LR
    P["父 Runner 的委派工具"] -->|內部准入 API<br/>短效 capability| O["來源 Orchestrator<br/>A2A Client"]
    O -->|取得明確 URL| C["目標 Agent Card"]
    C -->|A2A interface 與擴充能力| O
    O <-->|A2A SDK<br/>Message／Task／Artifact| T["目標 Runner A2A Server<br/>可經遠端 Gateway 公開"]
```

本機與跨主機委派都走這條路徑。來源 Runner 不直接擔任 A2A Client；目標 Runner 擁有與執行 Task，Gateway 負責驗證、索引及 relay。跨主機 direct 也由入口 A2A Client 呼叫，但另使用 Session Extension 管理持續對話。本機 direct 維持 Prompt SSE。

| 路由用途 | Runner 直接公開 | 經目標 Orchestrator Gateway 公開 |
|---|---|---|
| Agent Card | `/.well-known/agent-card.json` | `/a2a/agents/:agentId/.well-known/agent-card.json` |
| A2A interface | `/a2a/protocol/*` | `/a2a/agents/:agentId/protocol/*` |
| Session v1 | `/a2a/session/v1/*` | `/a2a/agents/:agentId/session/v1/*` |

呼叫方在 `agent.json` 的 `a2a.cardUrl` 填入可連線的 Card 地址；遠端直接對話與委派都先取得這份 Card，再使用它宣告的 A2A 服務地址。Runner 與 Gateway 依收到請求的協定及 Host（含 port）產生 Card 的服務與 Session 管理 URL。同一主機多個 Runner 以不同 port 區分；經 Gateway 時以 Agent ID 路徑區分。部署細節見 [DEPLOYMENT.md](DEPLOYMENT.md#runtime-網路現行部署)。

## Catalog、Card 與 Skills

Catalog 是本機的代理人登錄及路由設定，每個目標擇一：

| 設定 | 用途 |
|---|---|
| `endpoint` | 本機 Runner；直聊走 Prompt SSE，委派從此位址取得 Card 後走 A2A |
| `a2a.cardUrl` | 遠端 Agent Card；直聊與委派依 Card 走 A2A |

遠端 alias 範例：

```json
{
  "id": "remote-device-helper",
  "name": "遠端設備助理",
  "description": "查詢設備狀態與分析異常",
  "a2a": {
    "cardUrl": "http://192.0.2.20:10002/.well-known/agent-card.json"
  }
}
```

| 資料 | 權威來源 | 用途 |
|---|---|---|
| alias、`allowedTargets` | 來源 Catalog | 決定本地可選、可委派的目標 |
| `supportedInterfaces` | 目標 Card | 決定實際 A2A endpoint、binding 與協定版本 |
| `securitySchemes`／`securityRequirements` | 目標 Card | 描述認證需求；Client 仍須有相容的憑證提供方式 |
| `capabilities.extensions` | 目標 Card | 宣告 Session、委派等額外能力 |
| Card `skills` | 目標 Agent 的 `a2a.skills` | 對外能力描述、範例及文字媒體模式 |
| pi Skills | 目標 `skills/*/SKILL.md` | Runner 內部操作知識與步驟，按需載入 |

Card skills 與內部 pi Skills 不自動互相匯出。skills 描述能力，呼叫仍是 A2A Message，由目標處理需求；Card 的 Agent `version` 與 interface 的 `protocolVersion` 各自表示不同版本。

`list_agents` 透過 capability 查詢 `/a2a/agents`，取得依來源 `allowedTargets` 篩選的本機與已登錄遠端目標。來源 Catalog 有宣告 `a2a.skills` 時，目錄回傳技能的 id、名稱、說明，以及選填的 `tags`、`examples`。說明宜交代可查的資料來源、適用時段、交付結果與限制；範例只放公開的典型問法，不放憑證、會員資料或執行指令。範例不是設備覆蓋清單，也不代表會員已獲授權。查詢不探測服務健康或即時抓取遠端 Card；沒有宣告技能的 alias 仍可依其描述選擇。服務身分查詢同一目錄時只列本機公開目標。外部自動發現見[外部代理人發現](ARCHITECTURE.md#外部代理人發現尚未實作)。

## 能力與擴充

| 能力 | 適用情境 | 核心承諾 |
|---|---|---|
| 標準文字 A2A Task | 外部 Agent 的任務整合 | Card、Message、Task、結果；不推定有平台 Session 管理 |
| `urn:iotbot:delegation:v1` | 平台受控委派 | 單層 delegated context、父子關聯與結構化交接 |
| `urn:iotbot:delegation-events:v1` | 平台委派進度 | 在 A2A metadata 中傳遞 Runner 事件及交接資訊 |
| `urn:agent-bot:session:v1` | 跨主機持續對話 | 建立、查詢、取消、刪除 context，以及 operation／Task 去重與恢復 |
| `urn:agent-bot:shared-files:v1` | 共用儲存檔案工作 | 儲存域、簽章使用者綁定與檔案參照 |

以上 URI 都是平台擴充。Runner Card 將它們宣告為可選；入口建立遠端持續對話時仍要求 Session v1。只有標準 A2A 的外部目標可接收文字委派，無法據此保證平台的單層限制或遠端資料刪除。

## 委派核心流程

1. 父 direct Session 用 `list_agents` 找到目標 ID，再呼叫 `delegate_agent` 或 `delegate_parallel`。參數與使用規則見[委派工具表](ARCHITECTURE.md#代理人查詢與委派工具)。
2. 來源 `/a2a/delegations/stream` 驗證 capability、使用者、父 Session／Run、`delegation.enabled`、`allowedTargets`、單層及並行限制，先建立／沿用本地 child 與 Run 記錄。
3. Client 取得目標 Card。宣告委派擴充時，A2A Message 的 metadata 帶委派 envelope；否則只送文字 Task。
4. 平台目標驗證 envelope，以 delegated child 執行。child 沒有再次委派工具，有效 `delegate_status` 回報會立即結束本次執行。
5. 來源處理 Task 狀態、交接結果及可交付檔案，再將工具結果交回父 Agent。

多輪需求由協調者把原意與同一對話已確認的對象、時段（含時區）、現象、來源及交付要求整理成獨立子任務。平台傳送這段 `prompt` 和授權附件參照，不會自動把父對話歷史交給子代理人。

平台目標的 `needs_confirmation` 可透過委派事件交接，父 Agent 向使用者確認後可重新委派並沿用 child；這是新 Run／Task，不是自動續接同一 Task。平台目標也可能在 A2A 狀態使用 `input-required`；若沒有先收到平台的委派結束事件，現行 Client 會將 `input-required` 或 `auth-required` 回報為錯誤。標準 A2A 外部目標的互動能力須另外驗證。

遠端直聊的已驗證會員帳號由限時 Session send grant 傳遞；委派由已驗證的父工作授權取得帳號。沒有已驗證帳號時，工具不能從對話推測身分。A2A 服務金鑰與授權資料須經可信網路或加密通道傳遞。

| 識別 | 對應 |
|---|---|
| child Session ID | 由父 Session＋目標 alias 決定；同目標再次委派沿用 |
| A2A `contextId` | 平台委派 envelope 的 `childSessionId` |
| A2A `taskId` | 目標為一次 A2A 工作分配的識別；來源保存委派 Run 狀態 |
| envelope `toAgentId` | Card 委派擴充 `params.agentId`，可與本地 alias 不同 |
| envelope `depth` | 固定 1；目標檢查 depth、目標身分與 context 一致 |

來源內部 SSE 可用相同 Run ID 在同程序內重連回放；收到 `delegation_end` 或 `delegation_error` 即結束等待，不以子 Runner 的 `done` 或 HTTP 斷線代替交接。重連後仍無終態時回報串流未完成或傳輸錯誤；不可自行換新 Run 重做未知結果。取消使用 `/a2a/delegations/:runId/cancel`，必須符合原委派的使用者、來源 Session、代理人與授權 Run 範圍。這項回放不承諾程序重啟後仍保存同一事件佇列。

## 遠端對話管理

入口建立一個使用者可見的 direct Session，遠端保存實際執行 context。入口固定保存 Card URL、interface、Session 管理 URL、遠端 agentId 與 contextId，並保存 Run／Task 對應及 UI transcript。

Session Extension 的 `params` 宣告 `profile: "agent-bot-session-v1"`、`agentId` 與 `baseUrl`。以下路徑皆相對於該 `baseUrl`：

| 操作 | 核心語義 |
|---|---|
| `PUT /contexts/:contextId` | body `{mode:"direct"}`，`Idempotency-Key=contextId`；同一身分與 context 冪等建立 |
| `GET /contexts/:contextId` | 查詢 creating／active／deleting／deleted |
| `GET /contexts/:contextId/operations/:runId` | 查詢持久 operation／Task 對應，不執行新工作 |
| `GET /contexts/:contextId/runtime` | 可選的實際 Run、模型、工具與使用者等待訊息；需要 read grant，不建立或還原 Session |
| `POST /contexts/:contextId/cancel` | 以 `{runId}` 取消指定執行；未指定時取消 context 內工作 |
| `POST /contexts/:contextId/steer`、`/follow-up` | 以 `{runId,message}` 控制目前執行 |
| `DELETE /contexts/:contextId` | 先保存 tombstone，再停止及清理；200 `deleted` 為完成，202 為待確認 |

每輪訊息以 Session metadata 帶 `operationId=runId`，目標先保留 operation 與內容摘要，再啟動 Task；同 ID 同內容回原 Task，不同內容回衝突。Compact 也走獨立 operation。

Card 的 Session extension 以 `params.observationVersion:1` 宣告 runtime 查詢。來源在新 context 的 binding 保存此能力；Gateway 沿用相同 read grant 轉送至 Runner。舊 binding 或外部端點不支援時，仍使用原有生命週期／Run 查詢，不能據此推測工具或等待訊息，也不會為了讀狀態重新派送工作。委派刪除 binding 仍只授權清理，不增加對子對話送訊息的權限。

遠端 direct 斷線不取消 Task，使用同 Run 與 `Last-Event-ID` 續接；確認 Task 終態才送 Web 結束事件。經 Gateway 的 managed direct 另有隱藏准入索引，可為目標 Run 簽發當地委派 capability；直接公開 Runner 不會自動建立 Orchestrator 的這份准入索引。

Session 刪除與 Task 取消是不同操作。Runner 的 Session v1 `params.delegatedDeletion:true` 宣告委派 context 可連動刪除；來源在派送前保存同 origin 的刪除 binding，以帶有 `mode:"delegated"` 的刪除 grant 呼叫該 context。委派仍由原本的 delegation envelope 建立；刪除時才建立或更新生命週期 tombstone。Gateway 依委派主體驗證自己的索引，Runner 依 caller namespace 清除 Task，不能刪到其他主體的 Task。只有 200 `deleted` 才完成；不支援或無法確認的目標保留為待清理。完整流程見[對話管理](ARCHITECTURE.md#對話管理)。

同一 caller 的 Task 目錄可能包含多個對話。清掉最後一個 Task 才移除空目錄；空的 `tasks/`、`a2a/` 按需建立，啟動也會清理舊空目錄。其他 caller、其他對話及 `contexts/` 的最小防重播紀錄會保留。Task 與 context 寫入和空目錄清理共用儲存佇列，清理不使用遞迴刪除。

## 認證與相容性

| 邊界 | 現行驗證 |
|---|---|
| 父 Runner → 來源准入 API | `X-Delegation-Capability`，綁定使用者、來源 Agent／Session、Run 與期限 |
| Client → Card／A2A Server | `X-A2A-Secret`；目前使用部署的 `A2A_SHARED_SECRET` |
| Session v1／managed A2A | 額外要求 `X-Agent-Bot-Grant`，綁定 issuer、subject、audience、context、scope 與期限 |

Session grant 使用 HMAC-SHA256；入口簽發兩分鐘有效的 grant，接收端拒絕超過五分鐘的有效期。owner 依已驗證的 issuer／subject 決定，不能以 body 中的 userId 取代。`ORCHESTRATOR_BASE_URL` 同時作 issuer，需穩定且節點唯一。

Card 與 RPC 不跟隨 redirect；HTTP+JSON interface 必須宣告 A2A 1.0，且與 Card 同 origin。Session 管理 URL 也受同 origin 限制；不支援的 required extension 會拒絕。遠端 direct 還檢查 streaming、Session profile 及目前支援的標頭認證 scheme。

目前的共用服務密鑰屬同一信任域，Client 會將它送到設定的 Card URL，因此 Catalog 只應登錄受信任端點。Session grant 的細粒度驗證已存在，但 Runner shell 仍可讀共用密鑰。安全政策集中見 [SECURITY.md](SECURITY.md)。

## 共用檔案參照

Runner Card 與 Client 均支援此共用儲存協商及資料契約。完整上傳、讀取、產出與下載流程見 [檔案管理](ARCHITECTURE.md#檔案管理)。

平台擴充 URI 為 `urn:agent-bot:shared-files:v1`；Card 的 `params` 宣告 `storageDomainId`。它表示目標可處理此 share 的授權參照，不能只靠相同目錄字串或 Card 宣告就略過部署掛載驗證。

| 項目 | 最小契約 |
|---|---|
| 檔案參照 | `{storageDomainId, relativePath}`；路徑相對於已授權使用者根目錄，不含使用者 ID 或主機絕對路徑 |
| 身分與範圍 | 經驗證的 context 授權綁定儲存域、使用者儲存身分、目標與期限；儲存身分的聲明須受簽章保護，不採信模型文字或未驗證的 metadata |
| Message 輸入 | 擴充 metadata 的 `inputs` 放參照陣列；入口已驗證，目標再驗證授權、路徑及檔案存在 |
| Task 產出 | 委派完成的 Task status metadata 的 `outputs` 放已完成檔案參照；direct 的檔案卡隨 UI 事件及歷史保存，檔案本體留在同一 SMB |
| delegated 交接 | `delegate_status.artifacts` 保留最多 8 個相對路徑，Runtime 轉成 `outputs`；來源驗證參照，不下載或複製產物 |

輸入 metadata 範例（委派另附 Runtime 簽發的 storageGrant）：

```json
{
  "urn:agent-bot:shared-files:v1": {
    "inputs": [
      { "storageDomainId": "shared-main", "relativePath": "data.csv" }
    ]
  }
}
```

儲存身分由入口在該儲存域下決定，兩端透過已驗證授權映射到同一 `/agent-data/<userId>`；遠端 managed context 的 owner 雜湊仍用於對話授權，不另外成為 NAS 使用者目錄。direct 的 storageBinding 受 Session grant 簽章保護並固定於 managed context；委派的 storageGrant 綁定 context、target、儲存使用者及最長兩分鐘接收期限。授權為目前使用者檔案根目錄，並非逐檔沙箱。擴充 URI 與參照本身不授予存取權。

遠端 direct 與委派使用同一契約。沒有相容擴充、儲存域不符、使用者映射失敗或路徑未授權時，在啟動帶檔工作前拒絕；只有文字的標準 A2A Task 仍可執行。跨主機檔案工作要求共用同一儲存域。

Agent 的 `link_file` 以同一使用者根目錄驗證產出並返回參照及顯示資訊，由**使用者入口** adapter 生成檔案 API 的預覽／下載 URL 與檔案卡，不直接沿用遠端主機的私有 URL。前台下載不經 A2A，也不依賴遠端 workspace API。Session／Run 只保存參照關聯，不因刪除對話而刪除檔案。

## 實作與驗證入口

| 範圍 | 程式 | 既有測試 |
|---|---|---|
| Card 驗證與委派 | [card.ts](../src/a2a/card.ts)、[client.ts](../src/a2a/client.ts)、[a2a.ts](../src/routes/a2a.ts) | [delegation-a2a-sdk.test.mjs](../test/delegation-a2a-sdk.test.mjs)、[delegation-session.test.mjs](../test/delegation-session.test.mjs) |
| 遠端直聊與恢復 | [session-client.ts](../src/a2a/session-client.ts) | [a2a-direct-session.test.mjs](../test/a2a-direct-session.test.mjs)、[a2a-session-client.test.mjs](../test/a2a-session-client.test.mjs) |
| Runner Task／Session | [server.ts](../container/runner/src/a2a/server.ts)、[sessions.ts](../container/runner/src/a2a/sessions.ts)、[task-store.ts](../container/runner/src/a2a/task-store.ts) | [a2a-server.test.mjs](../container/runner/test/a2a-server.test.mjs)、[a2a-session.test.mjs](../container/runner/test/a2a-session.test.mjs)、[a2a-task-resume.test.mjs](../container/runner/test/a2a-task-resume.test.mjs) |

以上為實作核對入口；Docker 網路、正式站 TLS、憑證與真實模型行為仍需部署環境驗證。
