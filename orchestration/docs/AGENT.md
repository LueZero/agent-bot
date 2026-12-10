# 代理人設定手冊

本文件說明 `agents/<id>/` 的配置與擴充方式。執行機制見[內部設計](pi-agent-design/README.md)，對話與檔案流程見[架構](ARCHITECTURE.md)，容器操作見[部署文件](DEPLOYMENT.md)。

## 新增代理人（快速流程）

1. 建立 `agents/<id>/agent.json`，本機代理人填 `endpoint`、`provider`、`model`。
2. 建立 `AGENTS.md`，描述角色、能力及交付要求。
3. 需要專業程式或依賴時建立 Dockerfile，否則使用 `agent-base:latest`。
4. 在 Compose 加入 `agent-<id>` 服務，掛載配置、Session、共用儲存與日誌。
5. 確認 `/health` 與 Orchestrator 代理人清單。登錄表監看 `agent.json` 變更；模型與資源於新 Session 載入。

遠端代理人以 `a2a.cardUrl` 登錄。先區分同信任域的受管 Runner 與接受匿名委派的獨立服務，再設定認證，見[跨主機代理人](#跨主機代理人)。

## 目錄結構

```text
agents/<id>/
├── agent.json
├── AGENTS.md
├── Dockerfile               # 有額外容器依賴時使用
├── models.json              # Pi 自訂模型配置
├── skills/<name>/SKILL.md
├── prompts/<name>.md
├── tools/<name>.mjs
└── agents/<name>.md          # 本機子代理人定義
```

模型、工具與角色配置從容器 `/agent-config` 載入；使用者 cwd 為 `/agent-data/<userId>`。專業程式依各 Dockerfile 安裝，交付檔案的輸出位置由 Runtime 使用者根目錄決定。

## 模型配置指南

| 條件 | 載入方式 |
|---|---|
| 沒有 `baseUrl` | 使用 SDK ModelRuntime；provider 與 model 須在可用模型定義內 |
| 有 `baseUrl` | 在該 Session 的 ModelRuntime 註冊 OpenAI 相容模型與指定 API 位址；provider 為識別名稱 |

目前用 `agent.json` 的 `baseUrl` 自動註冊的是文字模型。需要讓 Runner 自己讀圖時，改由 Pi 的 `models.json` 設定支援視覺的模型與 `input: ["text", "image"]`；在 `agent.json` 選同一組 `provider`／`model`，不加 `baseUrl` 覆寫模型。附件能上傳或經 A2A 轉送，不代表接收端模型能辨識圖像。

Runner 必須有 `provider` 與 `model`。下列為地端配置範例，模型名稱替換為伺服器實際提供的 ID：

```json
{
  "id": "my-agent",
  "name": "資料代理人",
  "description": "整理資料並產出報表",
  "endpoint": "http://localhost:29001",
  "provider": "lmstudio",
  "model": "server-model-id",
  "baseUrl": "http://host.docker.internal:1234/v1",
  "apiKey": "none",
  "contextWindow": 65536,
  "maxTokens": 8192,
  "tools": ["read", "write", "edit", "bash", "grep", "find", "ls", "subagent"],
  "delegation": { "enabled": true, "maxParallel": 2 }
}
```

### 認證設定

| `apiKey` | 來源 |
|---|---|
| `"env:VAR_NAME"` | 必須有值；未設定或全空白時 Runner 回報設定錯誤，不改用 OAuth、其他 key 或地端佔位值 |
| 直接字串 | 該值作為 runtime API key |
| `"none"` 或省略，且有 `baseUrl` | 使用地端 `local-no-auth` 佔位值 |
| 省略，且為雲端模型 | SDK 的 provider 環境變數或 OAuth 登入資料 |

雲端 OAuth 登入資料由 `~/.pi/agent/auth.json` 提供；參考 Compose 掛載至 Runner 的 `/home/node/.pi/agent`。憑證管理見 [SECURITY.md](SECURITY.md)。

## agent.json 欄位參考

| 欄位 | 用途 |
|---|---|
| `id`、`name` | 登錄與顯示資訊；登錄 ID 以目錄名稱為準，未填 name 時使用 ID |
| `description` | 前台與 `list_agents` 的能力摘要 |
| `endpoint` | 本機 Runner URL，與 `a2a.cardUrl` 互斥 |
| `provider`、`model` | Runner 必填的模型選擇 |
| `baseUrl` | OpenAI 相容 API 位址 |
| `apiKey` | 指定值、`env:VAR_NAME` 或 `none` |
| `contextWindow`、`maxTokens` | 模型容量；地端有效上限見[模型容量](#模型容量與-compaction--對話壓縮) |
| `compat` | 模型伺服器相容選項，如 `maxTokensField`、`supportsReasoningEffort` |
| `temperature`、`topP` | 覆寫任務取樣設定 |
| `thinkingLevel` | 思考強度，由模型與伺服器實際能力決定 |
| `tools`、`excludeTools` | 工具白名單與排除項目；空陣列或省略都不會啟用 SDK 預設的讀寫與 shell。平台仍依模式加入檔案連結與委派工具，`excludeTools` 優先 |
| `noTools` | `all` 停用所有工具，`builtin` 停用內建工具 |
| `a2aEnabled` | 是否列為可接受委派的目標，預設接受 |
| `a2a.cardUrl` | 遠端 Agent Card 的絕對 HTTP(S) URL |
| `a2a.auth` | 匿名獨立服務設 `"none"`；省略時會傳平台服務密鑰，只適用於同一信任域 |
| `a2a.version`、`a2a.provider` | Card 版本及服務提供者資訊；不是模型 provider |
| `a2a.skills` | 明確公開的 Card 能力描述，每項含 id、name、description |
| `delegation.enabled` | direct Session 是否能發起委派，預設 false |
| `delegation.maxParallel` | 一批委派／受管前景子代理人的數量限制，預設 2、上限 8 |
| `delegation.allowedTargets` | 可委派目標的 ID 白名單 |
| `allowSubagentWhenDelegated` | delegated Session 是否可用受管前景 subagent，預設 true |

`a2a.skills` 描述對外能力；`skills/<name>/SKILL.md` 提供 Agent 內部操作知識。Card 宣告與範例見 [A2A.md](A2A.md#catalogcard-與-skills)。

前台 `/api/agents` 與 `/api/agents/:id` 只回傳代理人識別、顯示資訊與模型摘要；管理員另可查看 Runner endpoint。這兩個 API 都不回傳原始配置或模型認證。

## AGENTS.md — 系統提示

AGENTS.md 寫領域職責、任務範圍、專業程式位置與交付規格。平台安全、執行額度、使用者根目錄與工具定義由 Runner 提供。

```markdown
# 資料代理人

負責清理使用者指定的資料集並產出報表。

## 程式與檔案

專業程式位於 /opt/agent-app。輸入使用 Runtime 選定附件；報告寫入 Runtime 使用者根目錄內指定位置，完成後以 link_file 交付。
```

### 平台如何組成系統提示

Runner 使用該 Agent 配置來源的 AGENTS.md、SYSTEM.md、APPEND_SYSTEM.md，再加入安全與操作規範、已驗證 cwd 與 Skill 提示。使用者檔案中的同名提示或 `.pi` 資源作為資料處理，不載入為平台配置。

每位使用者的 cwd 分開，不影響角色載入：Runner 透過 `agentsFilesOverride` 指定配置來源的 AGENTS.md，無須複製到 `/agent-data/<userId>`。內容在建立／重新建立 AgentSession 時讀取；編輯後以新對話或 Runner 重啟後重新載入的對話確認，既有記憶體 Session 不保證立即套用。實作與驗證見[資源載入](pi-agent-design/12-extensibility.md#agentsmd-與使用者工作目錄)。

### 共用 SMB 工作目錄

- 同一使用者的所有 Agent／Session 共用 `/agent-data/<userId>`；Session 歷史各自保存。
- 遠端 SMB 入口及帳密只在該節點 `.env` 設定一次，各 Agent 沿用掛載；AGENTS.md 只需描述使用者目錄與交付要求。
- 程式從容器安裝位置執行，輸出參數明確指向使用者根目錄內的交付路徑。
- 檔案子目錄由任務、使用者或 Skill 決定。
- 上傳與產出直接出現在使用者檔案清單；`link_file({path})` 驗證完成檔案並回傳可攜檔案卡。
- 跨主機以相同儲存域與簽章身分解析檔案參照。完整流程見[檔案管理](ARCHITECTURE.md#檔案管理)。

## Skills — 技能

SDK 載入配置來源 `skills/` 的技能清單，將名稱與描述放進 system prompt。模型選定適用技能後，以 `read` 讀取 SKILL.md 全文；腳本與資源路徑相對於該 Skill 的實際目錄。

```markdown
---
name: data-analysis
description: 清理指定表格、彙整欄位並產出統計報表時使用。
---

# 資料分析

1. 直接讀取 Runtime 選定的附件。
2. 執行本 Skill scripts 內的程式，輸出至使用者指定位置。
3. 驗證報告後，以 link_file 回傳相對路徑。
```

名稱與描述應可清楚辨識用途。`disable-model-invocation: true` 的 Skill 不列入自動選擇清單。新增或修改技能後，新 Session 會重新載入。

## Custom Tools — 自訂工具

Runner 載入配置來源 `tools/*.js`、`*.mjs` 的 default export，可為單一 ToolDefinition 或陣列。以下範例不依賴額外套件：

```js
export default {
  name: 'echo_text',
  label: 'Echo text',
  description: '回傳呼叫者提供的文字。',
  parameters: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  async execute(toolCallId, params, signal) {
    signal?.throwIfAborted();
    return { content: [{ type: 'text', text: params.text }] };
  },
};
```

需要每個 Session 的執行期身分時，default export 也可以是工廠函式，接收 `{ Type, getUserAccount, agentDir }` 並回傳工具定義或陣列。`Type` 來自 Runner，`agentDir` 是可信配置來源；`getUserAccount()` 只在執行期間提供經驗證的會員登入名稱，沒有可信帳號時回傳 `undefined`。工具必須在每次呼叫時取得並檢查它，不可讓模型指定帳號，也不可沿用前一輪身分。未傳遞會員身分的排程、語音或遠端工作會得到 `undefined`。

工具工廠也可取得 `getAttachments` 和 `getAttachmentDownloadUrl`。工具執行時，用 `getAttachments()` 選取本輪附件；只需在本地讀檔時，不必產生網址。若要交給外部服務，再呼叫 `await getAttachmentDownloadUrl(file.fileId, signal)`。只有平台已授權對外發布的附件才能取得短效網址；收到標準 A2A 附件本身不代表獲得轉交權限。不要接受模型自填的下載網址，也不要在回覆或日誌中輸出票證。

載入失敗會記錄警告並略過該檔。Node 模組快取仍適用；同一路徑程式內容變更後若未重載，重啟 Runner。

### 自訂工具結果卡

`content` 是給模型的工具結果；若也要在 Web 顯示卡片，請另外回傳 `details.presentation`。例如工具完成報表後：

```js
return {
  content: [{ type: 'text', text: '報表已完成。' }],
  details: {
    presentation: {
      title: '報表已完成',
      lines: ['統計期間：2026 年 11 月'],
      link: { label: '開啟報表', url: 'https://reports.example.com/monthly' },
      review: { fields: [{ label: '統計期間', value: '2026 年 11 月' }] },
    },
  },
};
```

- `title` 必填，最多 250 字元；`lines` 必填，可為空陣列，最多 24 行、每行最多 2000 字元。請只放可讓使用者看見的純文字，不要放憑證。
- `link` 選填：`label` 最多 100 字元，`url` 最多 2048 字元，僅接受不含帳密的 HTTP(S) 網址。連結不合法時仍顯示文字。
- `review` 選填：`fields` 接受 1 至 8 筆 `{ label, value }`，名稱與值都是非空純文字，分別最多 80 和 500 字元。欄位格式無效就不顯示驗證區。按「送交 AI 驗證」把這些欄位當資料送入同一對話，請 AI 使用唯讀工具核對；不新增權限、不執行核准。工具不能指定提示詞、網址或要執行的工具。
- 不需註冊卡片或修改提示詞。直聊、單一委派與平行委派都用同一格式；沒有回傳此欄位的工具照常運作。[資料流與適用範圍](pi-agent-design/06-tools.md#結果卡資料流)

### 內建工具名稱（agent.json → tools 陣列）

| 名稱 | 用途 |
|---|---|
| `read`、`write`、`edit` | 讀取、寫入與編輯檔案 |
| `bash` | 執行命令與專業程式 |
| `grep`、`find`、`ls` | 搜尋與列目錄 |
| `subagent` | 同一容器內啟動子程序代理人，須列入 tools |
| `link_file` | 平台提供的完成檔案連結工具，path 相對於使用者根目錄 |

`link_file` 的工作是驗證與取得連結；內容由讀寫工具或專業程式產生。`noTools` 有設定時，平台不自動加入此工具。

## Prompt Templates — 提示詞模板

配置來源的 `prompts/<name>.md` 以檔名作為 `/name` 指令。本機 Agent 的前台清單來自 `GET /api/agents/:id/prompts`，送出原始指令後由 SDK 展開。

```markdown
---
description: 整理指定資料集的重點
---
整理以下資料集並回傳摘要：$1
```

常用參數為 `$1`、`$2` 與 `$ARGUMENTS`。模板是對話輸入捷徑，執行仍使用相同 Session、工具及使用者檔案範圍。

## 委派：讓代理人互相合作

| Session | 平台工具 |
|---|---|
| direct 且 delegation.enabled=true | `list_agents`、`delegate_agent`；maxParallel≥2 時另有 `delegate_parallel` |
| delegated | `delegate_status`；可依配置使用受管前景 subagent |

先查詢可用目標，再送出聚焦任務與必要檔案：

```json
{
  "toAgentId": "worker-id",
  "prompt": "讀取指定資料並產出報告，完成後回報相對檔案路徑。",
  "filePaths": ["data.csv"]
}
```

- 本輪附件自動合併 `filePaths` 並轉為授權參照。
- 同一父 Session 再委派同一 Agent，沿用固定 child Session 與歷史。
- `delegate_parallel` 接受 2..maxParallel 個不同目標，等待各分支完成後彙整；適用互相獨立的工作。
- 來源超額回 `DELEGATION_LIMIT`，child 已執行中回 `DELEGATION_IN_PROGRESS`，目標 Session 忙碌回 `SESSION_BUSY`。
- 取消以 Run 為單位；傳輸未知不自動重送有副作用的工作。協定與其他錯誤碼見 [A2A.md](A2A.md)。

## 委派完成狀態交接

delegated Session 以一次有效 `delegate_status` 結束本次執行：

```json
{
  "status": "success",
  "summary": "已完成資料整理與報告。",
  "artifacts": ["report.pdf"]
}
```

`needs_confirmation` 必須附 `remaining`，說明需要父代理人或使用者決定的內容。缺少有效回報或交接後仍呼叫其他工具，來源會回報該工作的狀態未確認；本輪不再向該目標派送，不可改派同一工作來繞過確認。已要求的獨立工作不受影響。

`artifacts` 最多 8 個已完成檔案，路徑相對於使用者根目錄。工具先驗證存在與範圍，來源再驗證檔案類型並計算 SHA-256，直接交回共用檔案參照。檔案 API 的類型與下載規則見[檔案管理](ARCHITECTURE.md#檔案管理)。

## 集中管理執行政策

[`agents/runtime-policy.json`](../agents/runtime-policy.json) 是執行政策來源，設定由新 Run 取得並保存版本。

| 參數 | 預設 | 用途 |
|---|---:|---|
| `runTimeoutMs` | 1800000 | 單次 Run 總期限 |
| `connectTimeoutMs` | 45000 | 建立連線與控制請求 |
| `modelRequestTimeoutMs` | 300000 | 模型請求期限 |
| `modelIdleTimeoutMs` | 300000 | 模型串流閒置期限 |
| `delegationTimeoutMs` | 1740000 | 單次委派期限 |
| `compactionTimeoutMs` | 300000 | 壓縮期限 |
| `cancelGraceMs` | 4000 | 取消後等待停止確認 |
| `modelMaxRetries` | 3 | 模型暫時性錯誤重試次數 |
| `retryBaseDelayMs` | 2000 | 重試退避基數 |

跨主機與父 Run 政策只能縮限；退避延遲取較嚴格的較大值。Runner 取得有效政策後保留磁碟快取；首次無有效政策時拒絕工作。執行中 Run 使用開始時的政策。

工作區從中央 `GET /api/runtime-policy` 取得執行期限；Runner 以服務身分向同一中央入口的 `GET /a2a/runtime-policy` 取得政策。Run API 顯示該次有效值。執行與停止流程見[對話管理](ARCHITECTURE.md#對話管理)。

## 子代理人

在 tools 加入 `subagent`，並於 `agents/<name>.md` 定義角色。前景任務繼承父 Run 期限、取消及數量限制；direct 可明確要求背景執行，delegated 限前景 single／parallel。範例與模型配置見 [SUBAGENT.md](SUBAGENT.md)。

## Thinking/Reasoning — 思考模式

`thinkingLevel` 交由 SDK 與模型處理。地端配置有此欄位且非 `off` 時，Runner 將模型標記為 reasoning；伺服器相容參數由 `compat` 指定。模型有回傳思考內容時，Runner 以 thinking 事件送往前台。

## Agent 執行政策與接續

每個 prompt 有獨立額度：最多 100 回合、140 次工具呼叫，第 80 回合提示收斂。重複呼叫與重複錯誤先提示換方法，持續違反時以 `done.paused=true` 與 continuation 交回。使用者下一輪接續取得新的額度，保留既有歷史與檔案。

任務取樣預設為 execution 0.1、analysis 0.2、design 0.3，topP 為 1；各 Agent 可覆寫。實作見[執行迴圈](pi-agent-design/05-agent-loop.md)。

## 模型容量與 Compaction — 對話壓縮

地端模型的有效 context 取配置與可探測載入值的較小者，預設 32768；有效 maxTokens 最多為 `max(1024, floor(context×0.25))`，同時受宣告值限制。LM Studio 探測快取 30 秒；其他伺服器依宣告值。

Agent 建立時依有效上限計算壓縮參數，地端模型在 prompt 前重新核對。模型伺服器並行容量需依其部署配置驗證；system prompt、Skills 與工具 schema 的開銷隨配置改變。計算與事件見 [COMPACTION.md](COMPACTION.md)。

## Dockerfile — 容器擴充

```dockerfile
FROM agent-base:latest
USER root
RUN apk add --no-cache python3 py3-pip
COPY agents/my-agent/app /opt/agent-app
```

base 提供 Runner 與共用 entrypoint。專業程式安裝在容器目錄；配置以 `/agent-config` 掛載。不同作業系統基底的 Agent 依各 Dockerfile 建置 Runner；建置順序見 [DEPLOYMENT.md](DEPLOYMENT.md#build-階段)。

## 代理人部署指南

### 本機代理人

以下是通用 Runner 範例。將 `agent-my-agent` 加入 Compose 的 `services`，並備妥 `agents/my-agent` 配置。若範例的主機端連接埠已被使用，請更換並同步修改中央登錄的 `endpoint`。

```yaml
agent-my-agent:
  image: agent-base:latest
  ports:
    - "127.0.0.1:29001:9999"
  environment:
    - PORT=9999
    - AGENT_ID=my-agent
    - AGENT_DIR=/agent-config
    - SESSIONS_DIR=/sessions
    - FILE_ROOT=/agent-data
    - STORAGE_DOMAIN_ID=${STORAGE_DOMAIN_ID:-shared-main}
    - ORCHESTRATOR_URL=http://orchestrator:9999
    - ORCHESTRATOR_BASE_URL
    - A2A_SHARED_SECRET=${A2A_SHARED_SECRET}
    - RUNNER_LOGS_DIR=/logs/agents/my-agent
  volumes:
    - ./agents/my-agent:/agent-config:rw
    - ./data/sessions/agents/my-agent:/sessions
    - ${SMB_HOST_PATH:-./data/agent-data}:/agent-data
    - ./logs/agents:/logs/agents
```

共用儲存的掛載步驟見[新增需要共用儲存的 Runner](SMB.md#新增需要共用儲存的-runner)。Orchestrator 在 Docker 內會將本機 endpoint 的 localhost／127.0.0.1 改為 `agent-<id>:9999`；OAuth 憑證掛載見[部署文件](DEPLOYMENT.md#volume-階段)。

### 跨主機代理人

在中央 Orchestrator 的 `agents/<alias>/agent.json` 登錄目標直接提供的 Card。使用者在 Web 選取這個 alias 即可直聊；其他具有委派權限的 Agent 也可選它：

```json
{
  "id": "remote-helper",
  "name": "遠端資料代理人",
  "a2a": {
    "cardUrl": "http://192.0.2.20:29002/.well-known/agent-card.json"
  }
}
```

上例是同信任域的受管 Runner；不要把這種預設會傳送服務密鑰的設定用於未知端點。Runner 可直接發布 Session v1 擴充，以支援工作續接、停止與清理。Card 及其介面、管理 URL 須同 origin。使用共用檔案參照時，兩端須掛載同一 SMB 並使用同一 `storageDomainId`。

alias 是中央目錄中的名稱，不一定等於 Runner 在 Card 宣告的 ID。若要讓受管 Runner 在 direct 模式繼續委派，中央 alias 必須啟用 `delegation.enabled` 並允許目標，Runner 也需啟用對應工具、以 `ORCHESTRATOR_URL` 連到同一中央入口。沒有該父 Run 的中央授權便不能發起委派。

獨立服務不必部署 Runner 或掛載 SMB。其 Card 與 A2A 1.0 `HTTP+JSON` 介面均接受匿名請求時，在 `cardUrl` 旁設 `"auth": "none"`。直聊與委派都依 Card 支援的 MIME 類型以[標準 A2A Part](A2A.md#標準-a2a-附件)收發，不傳平台內部憑證，也不提供 Runner 專有控制。目前不支援需其他認證方式的外部端點。
