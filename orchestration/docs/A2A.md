# A2A 核心設計

本文件集中說明 Agent Bot 的 A2A 路由、能力宣告、委派與遠端對話契約。完整對話流程、對話管理及檔案管理見 [ARCHITECTURE.md](ARCHITECTURE.md)；代理人內部機制見 [pi-agent-design/README.md](pi-agent-design/README.md)。

## 目錄

- [角色與呼叫路徑](#角色與呼叫路徑)
- [Catalog、Card 與 Skills](#catalogcard-與-skills)
- [能力與擴充](#能力與擴充)
- [委派核心流程](#委派核心流程)
- [遠端對話管理](#遠端對話管理)
- [認證與相容性](#認證與相容性)
- [附件傳遞](#附件傳遞)：[共用檔案參照](#共用檔案參照)、[標準 A2A 附件](#標準-a2a-附件)、[對外下載與工具轉交](#對外下載與工具轉交)
- [實作與驗證入口](#實作與驗證入口)

## 角色與呼叫路徑

```mermaid
flowchart LR
    P["父 Runner 的委派工具"] -->|內部准入 API<br/>短效 capability| O["來源 Orchestrator<br/>A2A Client"]
    O -->|取得明確 URL| C["目標 Agent Card"]
    C -->|A2A interface 與擴充能力| O
    O <-->|A2A SDK<br/>Message／Task／Artifact| T["Card 宣告的 A2A Server<br/>受管 Runner 或獨立服務"]
```

中央 Orchestrator 是 A2A Client：本機與遠端委派、使用者選取遠端代理人的直接對話，都由它呼叫 Card 宣告的服務。只有本機直接對話使用 Runner Prompt SSE。Web 只連中央入口。

| 受管 Runner 提供的路由 | 用途 |
|---|---|
| `/.well-known/agent-card.json` | 將這個可達的 Card URL 登錄在中央目錄 |
| `/a2a/protocol/*` | Card 宣告的 A2A 1.0 `HTTP+JSON` 介面 |
| `/a2a/session/v1/*` | Card 以 Session v1 擴充宣告的選用管理介面 |

Runner 依 Card 請求的協定與 Host（含 port）產生服務及管理 URL。同一主機可用不同 port 公開多個 Runner。獨立服務可使用自己的路徑；Client 讀取其 Card，不自行拼接 RPC URL。若由代理終止 TLS，還須核對 Card 宣告的是同一個對外 HTTPS origin；見[部署文件](DEPLOYMENT.md#runtime-網路現行部署)。

## Catalog、Card 與 Skills

Catalog 是本機的代理人登錄及路由設定，每個目標擇一：

| 設定 | 用途 |
|---|---|
| `endpoint` | 本機 Runner；直聊走 Prompt SSE，委派從此位址取得 Card 後走 A2A |
| `a2a.cardUrl` | 依已登錄 Card 的介面直接對話或委派；額外管理能力以已協商的擴充為準 |

遠端 alias 範例：

```json
{
  "id": "remote-device-helper",
  "name": "遠端設備助理",
  "description": "查詢設備狀態與分析異常",
  "a2a": {
    "cardUrl": "http://192.0.2.20:29002/.well-known/agent-card.json"
  }
}
```

| 資料 | 權威來源 | 用途 |
|---|---|---|
| alias、`allowedTargets` | 來源 Catalog | 決定本地可選、可委派的目標 |
| `supportedInterfaces` | 目標 Card | 決定實際 A2A endpoint、binding 與協定版本 |
| `securitySchemes`／`securityRequirements` | 目標 Card | 描述認證需求；Client 仍須有相容的憑證提供方式 |
| `capabilities.extensions` | 目標 Card | 宣告 Session、委派等額外能力 |
| Card `skills` | 目標 Agent 的 `a2a.skills` | 對外能力描述、範例及可接受／產出的 MIME 類型 |
| pi Skills | 目標 `skills/*/SKILL.md` | Runner 內部操作知識與步驟，按需載入 |

Card skills 與內部 pi Skills 不自動互相匯出。skills 描述能力，呼叫仍是 A2A Message，由目標處理需求；Card 的 Agent `version` 與 interface 的 `protocolVersion` 各自表示不同版本。

本專案中央與 Runner 目前使用 `@a2a-js/sdk` 1.3.0，選用 Card 的 `HTTP+JSON`、`protocolVersion: "1.0"` 介面。若對方 Agent 的應用版本是 `2.x`，但仍提供相容的介面，可以接入；若 Card 只提供其他協定版本或傳輸，不會自動降級或改用其他介面。

內建並啟用 A2A 的代理人不必在各技能重複列出 `inputModes`：Runner 發布 Card 時會填入可接收的格式（純文字、Markdown、CSV、JSON、PDF、PNG、JPEG、WebP）。「能接收」指 Runtime 會把通過檢查的檔案交給當輪工作，不代表模型或外部服務能解析每種格式。`outputModes` 獨立設定：只回文字的技能可以收 CSV，再以 `text/plain` 回答。自訂技能仍可明確限制輸入；獨立代理人以其實際發布的 Card 為準。

`list_agents` 用有效父 Run 的 `X-Delegation-Capability` 查詢中央 `/a2a/agents`，取得依來源 `allowedTargets` 篩選的本機與遠端 alias；只有服務密鑰不能列出目錄。有宣告 `a2a.skills` 時，目錄包含技能的 id、名稱、說明及選填的 `tags`、`examples`。說明宜交代資料來源、適用時段、交付結果與限制，不放憑證或會員資料。查詢不探測健康或即時抓取遠端 Card；沒有宣告技能的 alias 仍可依描述選擇。外部自動發現見[外部代理人發現](ARCHITECTURE.md#外部代理人發現尚未實作)。

## 能力與擴充

| 能力 | 適用情境 | 核心承諾 |
|---|---|---|
| 標準 A2A Message／Task | 外部 Agent 的任務整合 | 以 Part 傳遞訊息或附件，以 Artifact 交付任務產物；不推定有平台 Session 管理 |
| `urn:iotbot:delegation:v1` | 平台受控委派 | 單層 delegated context、父子關聯與結構化交接 |
| `urn:iotbot:delegation-events:v1` | 平台委派進度 | 在 A2A metadata 中傳遞 Runner 事件及交接資訊 |
| `urn:agent-bot:session:v1` | 受管遠端對話 | 建立、查詢、取消、刪除 context，以及 operation／Task 去重與恢復 |
| `urn:agent-bot:shared-files:v1` | 共用儲存檔案工作 | 儲存域、簽章使用者綁定與檔案參照 |

以上 URI 都是平台擴充。標準 A2A 已足以直接對話或接受委派，不要求安裝 Runner。能用同一 `contextId` 續聊，不代表能重播工作、停止 Run、發起平台委派或刪除對方的資料。

## 委派核心流程

1. 父 direct Session 用 `list_agents` 找到目標 ID，再呼叫 `delegate_agent` 或 `delegate_parallel`。參數與使用規則見[委派工具表](ARCHITECTURE.md#代理人查詢與委派工具)。
2. 來源 `/a2a/delegations/stream` 驗證 capability、使用者、父 Session／Run、`delegation.enabled`、`allowedTargets`、單層及並行限制，先建立／沿用本地 child 與 Run 記錄。
3. Client 取得目標 Card。同信任域支援委派擴充時可用委派 envelope；獨立目標使用標準 Message／Task，附件放在 URL Part。
4. 平台目標驗證 envelope，以 delegated child 執行。child 沒有再次委派工具，有效 `delegate_status` 回報會立即結束本次執行。
5. 來源處理 Task 狀態、交接結果及可交付檔案，再將工具結果交回父 Agent。

多輪需求由協調者整理成獨立子任務。平台傳送任務說明與本輪授權的附件，不會自動把父對話歷史交給子代理人。第一次委派普通 Card 不帶 `contextId`。若成功回覆包含對方分配的 context，之後相同 child 只對原介面帶回它；若對方不提供 context，就只保留本地委派記錄，不假設遠端記得前次任務。既有 child 沒有保存遠端 context 時，也不會拿本地 ID 代替。

平台目標的 `needs_confirmation` 可透過委派事件交接，父 Agent 向使用者確認後可重新委派並沿用 child；這是新 Run／Task，不是自動續接同一 Task。平台目標也可能在 A2A 狀態使用 `input-required`；若沒有先收到平台的委派結束事件，現行 Client 會將 `input-required` 或 `auth-required` 回報為錯誤。標準 A2A 外部目標的互動能力須另外驗證。

只有同信任域的受管目標可用會員身分：受管直聊由限時 Session send grant 傳遞，平台委派則由已驗證的父工作授權取得。沒有已驗證帳號時，工具不能從對話推測身分。服務金鑰與授權資料須經可信網路或加密通道傳遞。

| 識別 | 對應 |
|---|---|
| child Session ID | 由父 Session＋目標 alias 決定；同目標再次委派沿用 |
| A2A `contextId` | 受管委派使用 envelope 的 `childSessionId`；標準服務的 context 由對方分配，不把平台 Session ID 當成對方的識別 |
| A2A `taskId` | 目標為一次 A2A 工作分配的識別；來源保存委派 Run 狀態 |
| envelope `toAgentId` | Card 委派擴充 `params.agentId`，可與本地 alias 不同 |
| envelope `depth` | 固定 1；目標檢查 depth、目標身分與 context 一致 |

來源內部 SSE 可用相同 Run ID 在同程序內重連回放；收到 `delegation_end` 或 `delegation_error` 即結束等待，不以子 Runner 的 `done` 或 HTTP 斷線代替交接。重連後仍無終態時回報串流未完成或傳輸錯誤；不可自行換新 Run 重做未知結果。取消使用 `/a2a/delegations/:runId/cancel`，必須符合原委派的使用者、來源 Session、代理人與授權 Run 範圍。這項回放不承諾程序重啟後仍保存同一事件佇列。

## 遠端對話管理

兩種遠端目標都可在 Web 直接選取。建立使用者 Session 時只指定 `agentId`，不傳 `sessionId`；平台 Session ID 由中央 Orchestrator 分配。入口保存屬於該使用者的 direct Session、固定的 Card／interface、Run 與聊天記錄。

**標準 Card。** 第一輪透過 SDK 傳送 `Message.parts`，不自訂遠端 context。對方回覆 `contextId` 時，入口保存並在後續輪次帶回。無狀態服務可以不回傳 `contextId`；此時 Web 仍保有本地歷史，但不能保證對方記得上一輪。Web 維持相同 SSE：`session_start`、`text_delta`，以及終態 `done` 或 `error`。入口以自己的 Run 紀錄區分 `idle`／`running`；`availability:"available"` 與閒置時的 `controls.prompt:true` 表示可送訊息，不是對方的健康探針。`loaded:false`、`model:null` 不會阻擋對話；不提供 abort、steer、follow-up 或 compact。斷線或重啟不會以另一個 Message 重做結果不明的工作；刪除本地對話也不確認對方刪除了資料。

**受管 Session v1。** 入口另固定保存管理 URL、遠端 agentId、contextId 與 operation／Task 對應。以下是直接公開此擴充的受管 Runner 所提供的管理契約，不是一般 Card 必須實作的 API。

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

Card 的 Session extension 以 `params.observationVersion:1` 宣告 runtime 查詢。入口在新 context 的 binding 保存此能力，使用 read grant 直接查詢 Runner。舊受管 binding 不支援時，仍使用原有生命週期／Run 查詢，不能據此推測工具或等待訊息，也不會為了讀狀態重新派送工作。

受管 direct 斷線不取消 Task，可用同 Run 與 `Last-Event-ID` 續接；確認 Task 終態才送 Web 結束事件。受管 Runner 的 `ORCHESTRATOR_URL` 必須連到同一中央入口。只有中央 alias 允許委派、且 Runner 的 direct 模式啟用委派工具時，才可用該父 Run 的短效 capability 向中央入口發起委派。平台 delegated child 不得再次委派。

受管直聊將連續的文字／推理增量分批保存及送出，避免每個 token 都重寫持久紀錄而拖延 Task 完成。事件內容、順序與個別序號保持不變，仍在持久化後送出，Task 終態的確認條件也不變。

Session 刪除與 Task 取消是不同操作。受管 Runner 的 `params.delegatedDeletion:true` 宣告委派 context 可連動刪除；中央入口保存固定的同 origin 刪除 binding，以 `mode:"delegated"` 的 grant 請 Runner 清理該主體的 context／Task。此 grant 不能送訊息。只有 200 `deleted` 表示已確認遠端清理；未確認的清理保留待處理。完整流程見[對話管理](ARCHITECTURE.md#對話管理)。

同一 caller 的 Task 目錄可能包含多個對話。清掉最後一個 Task 才移除空目錄；空的 `tasks/`、`a2a/` 按需建立，啟動也會清理舊空目錄。其他 caller、其他對話及 `contexts/` 的最小防重播紀錄會保留。Task 與 context 寫入和空目錄清理共用儲存佇列，清理不使用遞迴刪除。

## 認證與相容性

| 邊界 | 現行驗證 |
|---|---|
| 父 Runner → 來源准入 API | `X-Delegation-Capability`，綁定使用者、來源 Agent／Session、Run 與期限 |
| Client → 同信任域 Card／A2A Server | `X-A2A-Secret`，使用部署的 `A2A_SHARED_SECRET` |
| Client → 匿名獨立 Card／A2A Server | 登錄 `a2a.auth: "none"`；不傳平台服務密鑰或會員標頭 |
| Session v1 管理／受管 direct | 額外要求 `X-Agent-Bot-Grant`，綁定 issuer、subject、audience、context、scope 與期限 |

Session grant 使用 HMAC-SHA256；入口簽發兩分鐘有效的 grant，接收端拒絕超過五分鐘的有效期。owner 依已驗證的 issuer／subject 決定，不能以 body 中的 userId 取代。中央的 `ORCHESTRATOR_BASE_URL` 同時作 issuer，應設定為穩定的對外地址。

Card 與 RPC 不跟隨 redirect；`HTTP+JSON` interface 必須宣告 A2A 1.0，且與 Card 同 origin。Session 管理 URL 也受同 origin 限制；不相容的認證或 required extension 會被拒絕。受管 Session v1 另要求 streaming、相容 profile 與服務認證。Card 的服務認證方案名稱不限，但必須宣告 `X-A2A-Secret` header API key，且其認證要求須相容；不能將有問題的受管設定降級為匿名。

省略 `a2a.auth` 時，Client 會把共用服務密鑰送到 Card URL，只能用於同一信任域。**接受匿名請求的獨立代理人**請登錄為 `{"id":"partner","a2a":{"cardUrl":"https://partner.example/.well-known/agent-card.json","auth":"none"}}`。標準直聊與委派都不向它提供服務密鑰、會員標頭、Session grant、委派 capability 或工具／儲存 grant。需要 OAuth、自訂 API key 等憑證的外部服務目前不支援；不要以平台共用密鑰代替。見 [SECURITY.md](SECURITY.md)。

## 附件傳遞

遠端直聊與所有委派都透過 A2A SDK；附件在訊息中的位置取決於雙方採用的契約。受管 Runner 共用同一儲存域時，在 `Message.metadata` 放授權參照（平台擴充）；獨立代理人則在 `Message.parts` 收到檔案（A2A 標準）。Card 的 `inputModes` 宣告能收哪些格式，並不指定使用哪一條路徑。

### 共用檔案參照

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

遠端 managed direct 的帶檔工作仍要求相容儲存域。同域委派也優先使用參照；目標必須驗證儲存使用者與路徑。不會預先為這些參照簽發 HTTP 下載網址。

### 標準 A2A 附件

Client 先檢查目標 Card 有無一個技能的 `inputModes`（未指定時繼承 `defaultInputModes`）可接受文字與所有附件 MIME；不符就不送 RPC。相容時，問題和附件是 A2A 1.0 `Message.parts` 中兩個獨立的 Part。例如：

```json
[
  { "text": "請摘要這份報表。" },
  { "filename": "report.csv", "mediaType": "text/csv", "url": "https://files.example.org/api/attachment-download?ticket=EXAMPLE" }
]
```

接收端依 `url` 下載檔案，不需要來源主機的路徑、fileId 或共用儲存授權。Card 宣告支援 CSV 並不保證對方能連到該網址。

平台委派工具會帶入父 Run 當輪的附件，這與自訂工具按檔名選擇要交給外部服務的附件不同。登錄可委派的外部目標前應確認資料分享範圍；上傳至檔案區但未引用的其他檔案不會因上傳而自動送出。

**外部呼叫平台 Runner**：標準入口按 Card 的技能與 MIME 驗證輸入，接受 inline `raw`，也可讀取普通公開 HTTPS URL（443、公網 IPv4、驗證 TLS、固定解析位址、不跟隨重新導向）。內網只接受已配置發布端的精確短效下載路由；其他私有來源可直接送 `raw`。單次最多 8 個檔案、合計 4 MiB，HTTP 閘道的 JSON 大小限制仍適用。這些檢查不代替服務認證。Runner 以標準 Artifact 回傳已透過檔案工具驗證的產物，而不是將本機路徑交給呼叫方。

標準檔案結果放在 `Task.artifacts[].parts`，或直接放在回覆的 `Message.parts`，可使用 `raw`（JSON 中為 base64）或 `url`。平台只處理結構化檔案 Part，不從回覆文字抓取網址。檔案交付以成功驗證並寫入任務所屬使用者的檔案區為準，不以模型宣稱「已完成」為準。

Client 依 Card 協商 `acceptedOutputModes`。接收結果 URL 時只向已登錄 Card 的同一 origin 下載，不跟隨重新導向，也不帶服務憑證。若檔案位於其他來源，可回傳 inline `raw`。每次交付最多 8 個檔案；總位元組數不超過上傳上限且最多 32 MiB；單次 SDK 回應上限為 8 MiB（含 base64／串流資料）。檔案只在收到完成狀態後匯入，不覆寫既有使用者檔案。

標準直聊與委派依 Card 的 `capabilities.streaming` 選擇 SDK 的 `sendMessageStream` 或 `sendMessage`；附件不要求串流。單次回傳如仍是 submitted／working Task，只在原 Run 期限內用 `getTask` 查詢同一 Task，不再送一次工作。標準直聊不提供使用者停止控制；標準委派的取消只針對已知、未結束的 Task。平台受控委派則要求串流，以保留進度與交付協定。

### 對外下載與工具轉交

來源 Orchestrator 以 `ORCHESTRATOR_BASE_URL` 發布下載網址。它必須是**實際接收端可回連**的 HTTP(S) 基址，可經反向代理子路徑；`localhost` 不會發布，但不影響文字或同域 SMB。此值也是受管 Session 的簽發者識別，應保持穩定。受管 Runner 使用同一基址辨識本部署發行的票證 URL。SDK 負責傳輸檔案 Part，不會替本機檔案提供下載服務；由來源發布 `GET /api/attachment-download?ticket=…`，不從請求 Host、目標 Card 或容器路徑猜址。

Orchestrator 在私有的 `SESSION_ROOT` 保存下載票證密鑰；不要放在使用者 SMB 目錄或傳給 Runner。下載請求須路由回簽發票證的 Orchestrator。票證可重讀，只對單一使用者的一個檔案版本有效，最長五分鐘且不超過 Run 期限。檔案刪除、內容更換、票證竄改或到期即不可讀。正式環境使用 HTTPS，反向代理與 APM 不得記錄此路由的查詢字串。

若工具呼叫的外部服務只收文字，[自訂工具](AGENT.md#custom-tools--自訂工具)在執行時才為本輪獲授權的指定附件取得短效網址，依對方 API 放進訊息。這是工具的 HTTP 請求，不是 A2A 檔案 Part；能透過標準 A2A 接收檔案，也不會自動取得將檔案轉給第三方的權限。部署驗收應由接收端下載非機密測試檔並核對內容，不只確認訊息裡有網址。

Agent 的 `link_file` 以同一使用者根目錄驗證產出並返回參照及顯示資訊，由**使用者入口** adapter 生成檔案 API 的預覽／下載 URL 與檔案卡，不直接沿用遠端主機的私有 URL。受管遠端恢復歷史時保留工具結果的文字及換行，檔案卡不依賴模型在答覆中重抄。前台下載不經 A2A，也不依賴遠端 workspace API。Session／Run 只保存參照關聯，不因刪除對話而刪除檔案。

## 實作與驗證入口

| 範圍 | 程式 | 既有測試 |
|---|---|---|
| Card 驗證與委派 | [card.ts](../src/a2a/card.ts)、[client.ts](../src/a2a/client.ts)、[a2a.ts](../src/routes/a2a.ts) | [delegation-a2a-sdk.test.mjs](../test/delegation-a2a-sdk.test.mjs)、[delegation-session.test.mjs](../test/delegation-session.test.mjs) |
| 遠端直聊與恢復 | [session-client.ts](../src/a2a/session-client.ts) | [a2a-direct-session.test.mjs](../test/a2a-direct-session.test.mjs)、[a2a-session-client.test.mjs](../test/a2a-session-client.test.mjs) |
| Runner Task／Session | [server.ts](../container/runner/src/a2a/server.ts)、[sessions.ts](../container/runner/src/a2a/sessions.ts)、[task-store.ts](../container/runner/src/a2a/task-store.ts) | [a2a-server.test.mjs](../container/runner/test/a2a-server.test.mjs)、[a2a-session.test.mjs](../container/runner/test/a2a-session.test.mjs)、[a2a-task-resume.test.mjs](../container/runner/test/a2a-task-resume.test.mjs) |

以上為實作核對入口；Docker 網路、正式站 TLS、憑證與真實模型行為仍需部署環境驗證。
