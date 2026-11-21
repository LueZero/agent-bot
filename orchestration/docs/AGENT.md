# 代理人設定手冊

這份文件說明如何在 `agents/<id>/` 建立與設定一個 pi 代理人（Agent），包含模型、系統提示、技能、自訂工具、委派、容器擴充與部署。適合第一次新增或調整代理人的開發者與維運人員。

> 設計背景與符合度請見 [`pi-agent-design/README.md`](pi-agent-design/README.md)（主要對應 [Ch.01](pi-agent-design/01-architecture.md)、[Ch.02](pi-agent-design/02-bootstrap.md)、[Ch.06](pi-agent-design/06-tools.md)、[Ch.08](pi-agent-design/08-sub-agents.md)、[Ch.12](pi-agent-design/12-extensibility.md)）。本文範例不代表平台已具備權限審核、沙箱或操作核准機制。

## 目錄

- [先看重點](#先看重點)
- [新增代理人（快速流程）](#新增代理人快速流程)
- [目錄結構](#目錄結構)
- [模型配置指南](#模型配置指南)
- [agent.json 欄位參考](#agentjson-欄位參考)
- [AGENTS.md — 系統提示](#agentsmd--系統提示)
- [Skills — 技能](#skills--技能)
- [Custom Tools — 自訂工具](#custom-tools--自訂工具)
- [Prompt Templates — 提示詞模板](#prompt-templates--提示詞模板)
- [委派：讓代理人互相合作](#委派讓代理人互相合作)
- [委派完成狀態交接](#委派完成狀態交接)
- [集中管理執行政策](#集中管理執行政策)
- [子代理人](#子代理人)
- [Thinking/Reasoning — 思考模式](#thinkingreasoning--思考模式)
- [Agent 執行政策與接續](#agent-執行政策與接續)
- [模型容量與 Compaction — 對話壓縮](#模型容量與-compaction--對話壓縮)
- [Dockerfile — 容器擴充](#dockerfile--容器擴充)
- [代理人部署指南](#代理人部署指南)
- [完整範例](#完整範例)

---

## 先看重點

- **一個代理人 = 一個目錄 + 一個 Runner 容器。** `agents/<id>/agent.json` 定義模型與工具，`AGENTS.md` 定義角色職責。
- **模型只看 `agent.json`。** 換模型改 `agent.json`，開新對話即生效，不需要環境變數。
- **`AGENTS.md` 只寫領域職責。** 安全邊界、作業規範、Skill 啟用方式等平台規則由 Runner 統一注入，不要複製到各代理人。
- **使用者可以直接和任何已登錄的代理人對話**（direct Session）。direct Session 可以委派其他代理人；被委派的 Session（delegated）不能再委派。
- **委派需要明確開啟**：在 `agent.json` 設 `delegation.enabled: true`。委派工具不是寫進 `tools` 陣列就會出現。
- **逾時等執行政策集中在 [`agents/runtime-policy.json`](../agents/runtime-policy.json)**，不要寫在各 Runner 的環境變數。

---

## 新增代理人（快速流程）

1. 建立 `agents/<id>/agent.json`（`endpoint` 填這個代理人 Runner 的 URL）。
2. 建立 `agents/<id>/AGENTS.md`（系統提示）。
3. 準備映像：直接使用 `agent-base:latest`，或建立 `agents/<id>/Dockerfile`（`FROM agent-base:latest` 再加上自己的依賴）。
4. 在 `docker-compose.yml` 新增 `agent-<id>` 服務，設定 `AGENT_ID`、image／build 與獨立的 host port。同一台主機可以部署多個代理人。
5. Orchestrator 會掃描 `agents/*/agent.json` 並監看變更自動重新載入；若清單沒有出現新代理人，重啟 Orchestrator。

Compose 範例與 volume 說明見 [代理人部署指南](#代理人部署指南)。

---

## 目錄結構

```
agents/<id>/
├── agent.json           # 必填：模型、工具、委派等基本設定
├── AGENTS.md            # 必填：系統提示（附加在 pi 預設 system prompt 之後）
├── Dockerfile           # 選填：需要額外依賴時才建立（繼承 base）
├── models.json          # 選填：子代理人子程序的模型設定（見 SUBAGENT.md）
├── agents/              # 選填：子代理人定義（pi-subagents 自動探索）
│   └── <name>.md
├── prompts/             # 選填：提示詞模板（/指令 快速展開）
│   └── <name>.md
├── skills/              # 選填：技能（按需載入的能力包）
│   └── <skill-name>/
│       ├── SKILL.md     # 必填：YAML frontmatter + 技能說明
│       └── scripts/     # 選填：輔助腳本
└── tools/               # 選填：自訂工具（每次建立 Session 時載入）
    └── <tool>.js        # ESM，export default ToolDefinition | ToolDefinition[]
```

`output`、`files`、`temp` 是 Runner 保留給使用者工作區的目錄名稱，代理人目錄第一層不可使用這三個名稱。

---

## 模型配置指南

所有模型設定都在 `agent.json`，**不需要任何環境變數**。`agent.json` 必須包含 `provider` 與 `model`，缺少任一欄位 Runner 直接報錯，不使用預設值。

### 雲端與地端：兩條路徑

| 條件 | 路徑 | 行為 |
|---|---|---|
| 沒有 `baseUrl` | 雲端模型 | Runner 呼叫 SDK 取得模型；`provider`／`model` 不在 SDK 支援清單內就直接報錯，不 fallback |
| 有 `baseUrl` | 地端模型（OpenAI 相容 API） | Runner 直接建立模型物件；`provider` 只是識別字串（`vllm`、`ollama`、`lmstudio`…），不需在 SDK 登錄 |

雲端模型 API Key 優先順序：`agent.json` 的 `apiKey` → 對應的環境變數 → SDK 內建 OAuth。

### 雲端 Provider 一覽

| `provider` 值 | 服務商 | 認證方式 |
|---|---|---|
| `github-copilot` | GitHub Copilot | OAuth（登入後存 `~/.pi/agent/auth.json`）|
| `anthropic` | Anthropic | API Key（`ANTHROPIC_API_KEY`）|
| `openai` | OpenAI | API Key（`OPENAI_API_KEY`）|
| `google` | Google Gemini | API Key（`GEMINI_API_KEY`）|
| `groq` | Groq | API Key（`GROQ_API_KEY`）|
| `openrouter` | OpenRouter | API Key（`OPENROUTER_API_KEY`）|
| `deepseek` | DeepSeek | API Key（`DEEPSEEK_API_KEY`）|
| `xai` | xAI Grok | API Key（`XAI_API_KEY`）|
| `mistral` | Mistral | API Key（`MISTRAL_API_KEY`）|

### 地端 Provider（需設 `baseUrl`）

| `provider` 值 | 軟體 | 常見 baseUrl |
|---|---|---|
| `vllm` | vLLM | `http://<host>:8000/v1` |
| `ollama` | Ollama | `http://host.docker.internal:11434/v1` |
| `lmstudio` | LM Studio | `http://host.docker.internal:1234/v1` |

- `provider` 是自由字串，只用於識別。
- `provider` 為 `lmstudio` 時，Runner 會讀取 LM Studio 實際載入的 context 長度，並自動使用 `max_tokens` 欄位（除非 `compat.maxTokensField` 另有指定）。

### apiKey 寫法

| 情境 | `apiKey` 值 | 效果 |
|---|---|---|
| GitHub Copilot OAuth | 不填 | 從 `~/.pi/agent/auth.json` 讀取 OAuth token |
| API Key 放環境變數 | `"env:ANTHROPIC_API_KEY"` | 從指定環境變數讀取，key 不進版控 |
| 地端模型不需 key | `"none"` | 使用 `local-no-auth` 佔位值 |
| 直接寫入（不建議） | `"sk-..."` | 直接使用，但**會進版控** |

---

## agent.json 欄位參考

### 欄位總表

| 欄位 | 必填 | 說明 |
|---|---|---|
| `id` | ✅ | 代理人 ID，須與 `agents/` 下的目錄名稱一致（不一致時以目錄名稱為準） |
| `name` | ✅ | 前台顯示名稱 |
| `description` | 建議 | 能力摘要；顯示在前台，也會出現在 `list_agents` 結果中讓其他代理人選擇委派對象。不會進入自己的 context |
| `endpoint` | 本機必填 | 此代理人 Runner 的 URL |
| `provider`／`model` | ✅ | 見 [模型配置指南](#模型配置指南) |
| `baseUrl` | 地端必填 | OpenAI 相容 API 位址 |
| `apiKey` | — | `"none"`／`"env:VAR"`／直接值 |
| `contextWindow` | 地端建議 | 宣告的 context 上限，預設 32768；實際使用值見 [模型容量](#模型容量與-compaction--對話壓縮) |
| `maxTokens` | 地端建議 | 單次輸出上限，預設 8192；最多為有效 context 的 1/4 |
| `compat` | — | 地端 OpenAI 相容性設定（見下方範例） |
| `thinkingLevel` | — | `low`／`medium`／`high`；不填表示停用 |
| `temperature`／`topP` | — | Sampling 覆寫值；通常不設（見下方說明） |
| `tools` | — | 工具 allowlist（見 [內建工具](#內建工具名稱agentjson--tools-陣列)） |
| `excludeTools` | — | 排除特定工具 |
| `noTools` | — | `"all"` 停用所有工具；`"builtin"` 只停用內建工具 |
| `a2aEnabled` | — | 是否接受其他代理人委派，預設接受；設 `false` 則不接受 |
| `delegation.enabled` | — | 是否能發起委派，預設 `false` |
| `delegation.maxParallel` | — | 同時進行的委派數，預設 2、上限 8；小於 2 時不提供 `delegate_parallel` |
| `delegation.allowedTargets` | — | 選填的委派目標白名單；不設表示所有接受委派的代理人 |
| `allowSubagentWhenDelegated` | — | 被委派時是否仍可使用 `subagent`，預設可以；設 `false` 關閉 |
| `remoteOrchestrator` | 跨主機 | 此代理人所在主機的 Orchestrator URL |
| `remoteAgentId` | — | 遠端 Orchestrator 上的代理人 ID（名稱不同時才需要） |

### 範例

```jsonc
{
  "id": "my-agent",
  "name": "我的代理人",
  "description": "專精資料整理與報表產出",
  "endpoint": "http://localhost:10010",

  // ── 模型 ──
  "provider": "lmstudio",
  "model": "my-model",
  "baseUrl": "http://host.docker.internal:1234/v1",
  "apiKey": "none",

  // ── 地端模型規格（雲端模型由 SDK 提供，設定無作用）──
  "contextWindow": 65536,
  "maxTokens": 8192,
  "compat": {
    "supportsDeveloperRole": false,    // vLLM/Ollama/LM Studio 通常需設 false
    "supportsReasoningEffort": false,  // 非推理模型設 false
    "supportsStore": false,            // vLLM/Ollama 通常需設 false
    "supportsStrictMode": true,        // 不支援 strict tool schema 時設 false
    "maxTokensField": "max_tokens"     // 伺服器只認 max_tokens 時指定
  },

  // ── 工具 ──
  "tools": ["read", "write", "edit", "bash", "grep", "find", "ls",
            "read_shared_file", "write_workspace_file", "link_workspace_file", "subagent"],

  // ── 協作 ──
  "a2aEnabled": true,
  "delegation": { "enabled": true, "maxParallel": 2 }
}
```

### Sampling 選項

`temperature` 與 `topP` 是選填覆寫值。未設定時平台依任務分類自動選擇：execution `0.1`、analysis `0.2`、design `0.3`，`topP` 皆為 `1`。建議保留預設，只有在相同案例重複測試後才對單一代理人覆寫。

---

## AGENTS.md — 系統提示

`AGENTS.md` 是代理人的角色說明，會**附加在 pi 預設系統提示之後**（不是取代）。

### 應該寫什麼

- 寫：領域職責、允許處理的範圍、專案知識、交付規格。
- 不寫：安全邊界、作業與確認規範、Skill 啟用方式、agent loop 限制、sampling、觀測日誌。這些由 Runner 統一提供。
- 工具本身的用法由工具定義描述，不需要在 `AGENTS.md` 重複；只有領域上的額外要求才補充。
- Skill 由各代理人團隊維護，平台不修改 Skill 內容。

```markdown
# 代理人名稱

你是…（角色定義）

## 能力說明
- …

## 工作目錄
工作目錄是目前使用者的工作區；代理人目錄第一層的項目會以原名出現，例如 `app/`、`src/`。

## 交付規範
1. …
```

### 平台如何組成系統提示

Runner 建立 Session 時依序加入：

1. 安全邊界（`SecureResourceLoader` 放在附加提示的第一項）。
2. 已驗證的 userId、工作目錄 `/workspace/<userId>/agent-config` 與相對路徑基準。
3. 代理人的 `AGENTS.md` 等原有附加內容。
4. 平台責任提示；代理人有 `read` 工具時再加入 Skill 啟用提示。

SDK 的 `cwd` 與 `agentDir` 都是 `/workspace/<userId>/agent-config`，並會掃描 `cwd` 及其父目錄的 `AGENTS.md` 依路徑順序拼接。

### 工作區與共享來源

Runner 為每位使用者建立可寫的 `/workspace/<userId>/agent-config`：

- 代理人來源目錄（容器內 `/agent-config`）的第一層項目會以 symlink 原名呈現，例如 `app -> /agent-config/app`。
- `output/`、`files/`、`temp/` 是使用者自己的實體目錄。
- 來源目錄以 `:rw` 掛載，所以**透過 symlink 修改的內容會寫回共享的 `agents/<id>`，影響所有使用者**；Runner 會在系統提示中提醒這點。在工作目錄根部新建的其他檔案只留在該使用者目錄。
- 保留名稱已存在普通檔案、目錄或指向其他位置的 symlink 時，Runner 回報衝突，不會覆蓋。

> 這裡的「隔離」是指 Session 的工作目錄與平台工具依 userId 分流，不是完整的檔案系統沙箱。同一 Runner 仍掛載多位使用者資料，內建 shell／檔案工具也可能繞過路徑檢查。詳見 [SECURITY.md](SECURITY.md) 與 [ARCHITECTURE.md](ARCHITECTURE.md#volume-缺陷)。

---

## Skills — 技能

技能是**按需載入**的能力包，遵循 [Agent Skills 標準](https://agentskills.io/specification)。任何模型都能使用技能（包含地端模型），因為技能只是文字指引，模型只要能讀檔並照做即可。

### 運作方式

1. 建立 Session 時，SDK 掃描 `agentDir/skills/`。
2. 每個技能的 `name` 與 `description` 注入系統提示，讓模型知道有哪些技能。
3. 遇到相關任務時，模型用 `read` 讀取完整的 `SKILL.md`，再依指引執行。

### SKILL.md 格式（必須含 YAML frontmatter）

```markdown
---
name: skill-name
description: 技能功能與使用時機。越具體越好，模型靠這段決定何時載入。
---

# Skill Title

## 步驟
1. …
2. …
```

| 欄位 | 必填 | 說明 |
|------|------|------|
| `name` | ✅ | 1–64 字元，小寫英數與連字號，如 `code-review` |
| `description` | ✅ | 最多 1024 字元；**缺少時技能會被跳過** |
| `license` | — | 授權說明 |
| `compatibility` | — | 環境需求（最多 500 字元）|
| `allowed-tools` | — | 空白分隔的預先允許工具清單 |
| `disable-model-invocation` | — | `true` 時不列入系統提示，只能用 `/skill:name` 呼叫 |

### 新增技能

1. 建立 `agents/<id>/skills/<skill-name>/SKILL.md`（含正確 frontmatter）。
2. 需要時在同目錄放 `scripts/`，模型可用 `bash` 執行。
3. 開新對話即生效（來源目錄是 bind-mount，Session 建立時重新掃描）。

---

## Custom Tools — 自訂工具

每次建立 Session 時，Runner 載入 `agentDir/tools/` 下的 `*.js`／`*.mjs`（ESM）。新增或修改工具後開新對話即可生效；載入失敗的檔案會記錄警告並略過。

### 工具檔格式

```js
// agents/<id>/tools/my_tool.js
import { Type } from 'typebox';

export default {
  name: 'my_tool',
  label: 'My Tool',
  description: 'LLM 看到的工具說明（影響模型何時選用）',
  promptSnippet: 'my_tool(param) → result',
  parameters: Type.Object({
    param: Type.String({ description: '參數說明' }),
  }),
  async execute(toolCallId, params, signal) {
    // signal 是 AbortSignal，長時間操作需定期檢查
    return {
      content: [{ type: 'text', text: '模型看到的結果' }],
      details: { /* 結構化資料，供 UI 使用 */ },
    };
  },
};
```

同一檔案可匯出多個工具：`export default [tool1, tool2];`

### 內建工具名稱（agent.json → tools 陣列）

**一般工具**（列在 `tools` 才會提供）：

| 名稱 | 功能 |
|------|------|
| `read` | 讀取檔案 |
| `write` | 寫入新檔案 |
| `edit` | 編輯現有檔案（diff-based）|
| `bash` | 執行 shell 命令 |
| `grep` | 全文搜尋 |
| `find` | 查找檔案 |
| `ls` | 列出目錄 |
| `read_shared_file` | 讀取上傳或委派交付的共享檔案；超過 200KB 只回傳前段 |
| `write_workspace_file` | 將內容寫入呼叫者指定的工作區相對路徑；預設不覆寫，也不決定產出目錄 |
| `link_workspace_file` | 為已寫入工作區的檔案取得顯示標記與下載連結 |
| `subagent` | 在容器內啟動子代理人程序（base image 已預裝 `pi-subagents`），見 [子代理人](#子代理人) |

**平台依 Session 類型自動提供的工具**（寫在 `tools` 也不會改變結果）：

| 名稱 | 何時提供 |
|------|------|
| `list_agents` | direct Session，且 `delegation.enabled: true` |
| `delegate_agent` | direct Session，且 `delegation.enabled: true` |
| `delegate_parallel` | direct Session，`delegation.enabled: true` 且 `maxParallel ≥ 2` |
| `delegate_status` | 僅限被委派（delegated）Session |

---

## Prompt Templates — 提示詞模板

提示詞模板是 Markdown 檔，讓使用者在前台輸入 `/指令名` 快速展開完整提示詞。

### 運作方式

1. SDK 掃描 `agentDir/prompts/*.md`，檔名即指令名。
2. 前台透過 `GET /api/agents/:id/prompts` 取得清單（`name`、`description`、`argumentHint`）。
3. 使用者輸入 `/` 觸發自動完成，選擇後可接著輸入參數。
4. 前台直接送出原始字串（如 `/review src/index.ts`），由 SDK 展開。

### 模板格式

```markdown
---
description: Review staged git changes for bugs and security issues
argument-hint: "[file-or-path]"
---
Review `$1` (or run `git diff --cached` if no argument). Focus on:
- Bugs and logic errors
- Security vulnerabilities
```

| frontmatter 欄位 | 說明 |
|------|------|
| `description` | 自動完成清單顯示的說明（不填則用第一個非空行）|
| `argument-hint` | 參數提示，如 `<PR-URL>` 或 `[file]` |

| 參數語法 | 說明 |
|------|------|
| `$1`、`$2` | 第 1、2 個位置參數 |
| `$@` 或 `$ARGUMENTS` | 所有參數合併 |
| `${1:-預設值}` | 有第 1 個參數就用它，否則用預設值 |
| `${@:2}` | 第 2 個參數起的所有參數 |

新增模板：在 `agents/<id>/prompts/` 建立 `<name>.md`，開新對話即生效。

---

## 委派：讓代理人互相合作

### 基本規則

| 項目 | direct Session（使用者直接對話） | delegated Session（被其他代理人委派） |
|---|---|---|
| 誰建立 | 使用者在前台選擇任一已登錄代理人 | 其他代理人的 `delegate_agent`／`delegate_parallel` |
| 可否委派 | 可以（需 `delegation.enabled: true`） | **不可以**：沒有 `list_agents`／`delegate_agent`／`delegate_parallel` |
| 結束方式 | 一般回覆 | 呼叫一次 `delegate_status` 交接 |
| 可否用 `subagent` | 可以（`tools` 含 `subagent`） | 可以，但只限前景執行；`allowSubagentWhenDelegated: false` 可關閉 |
| 前台顯示 | 一般對話 | 在父對話下以唯讀方式顯示 |

- 任何代理人都可以是委派發起者或接收者，不依角色限制。`delegation.enabled` 控制能否發起，`a2aEnabled` 控制能否被委派，兩者獨立。
- 新增代理人時只要寫好 `description`，協調者（例如 `main`）就能透過 `list_agents` 找到它，不需要修改任何路由清單。
- 委派只有一層：例如從 `worker-a` 的 direct Session 委派 `main` 是合法的，但被委派的 Session 不能再往下委派任何代理人。

### 委派工具

| 工具 | 用途 |
|---|---|
| `list_agents` | 取得已登錄代理人的 ID、名稱、`description` 與本機／遠端標記。清單代表「已登錄」，不代表容器正在執行 |
| `delegate_agent` | 委派一個目標並等待結果 |
| `delegate_parallel` | 一次同時派給 2..`maxParallel` 個**不同**目標，彙整各自結果與狀態 |

- 兩個委派工具本身依序執行，平行只發生在同一批 `delegate_parallel` 內。某一分支失敗不會自動取消其他分支；父 Run 取消時所有分支一起取消。
- 每個「父 Session + 目標」對應一個固定的 child Session，再次委派同一目標會沿用歷史；本機與跨主機使用同一個 child ID。目標可以是自己，但不會重入父 Session。
- 遇到傳輸失敗或 `needs_confirmation`，父 Session **本回合**不再委派，等使用者下一則訊息再決定；平台不會自動重送可能有副作用的工作。

### 併發限制

Orchestrator 在 `/a2a/call` 與 `/a2a/call/stream` 實際執行以下限制：

| 狀況 | 回應 |
|---|---|
| 同一來源 Session 同時進行的委派超過 `maxParallel` | `429 DELEGATION_LIMIT` |
| 同一 child Session 已有委派在執行 | `409 DELEGATION_IN_PROGRESS` |
| 目標 Runner 的同一 Session 已有 prompt 執行中 | `409 SESSION_BUSY` |

計數只存在單一 Orchestrator process 內，多副本部署不共享，也沒有「每個目標代理人」的全域併發上限。

### 路由：本機與跨主機

- **本機目標**：Orchestrator 直接連到目標的本機 Runner（`endpoint`）。
- **跨主機目標**：設定 `remoteOrchestrator`（必要時加 `remoteAgentId`），請求會轉送給對方的 Orchestrator，由對方再呼叫它自己的本機 Runner。**不會直接連遠端 Runner**，被轉送的請求也不會再轉送第二次。

設定方式見 [跨主機代理人](#跨主機代理人)。

### 檔案的傳遞

| 方向 | 規則 |
|---|---|
| 輸入 | 當回合的使用者附件會自動帶給被委派者，在提示詞後以 `[委派附件]` 區塊列出可用 `read_shared_file` 讀取的 `/shared/...` 路徑。跨主機時會先上傳到對方，使用對方的路徑。附件同步失敗就不送出任務 |
| 產出 | 只交付 `delegate_status.artifacts` 列出的檔案：工作區相對路徑，最多 8 個；平台下載後比對 SHA-256 存入來源端，回傳可讀路徑與檔案卡 |
| 未列出的變更 | 不交付、不整包同步工作區；結果會附上 `[Not delivered]` 說明哪些檔案被修改但未列入，需要時再委派一次並要求列入 artifacts |

檔案類型規則（上傳與委派產出共用）：

- MIME 由伺服器依副檔名決定，不採用用戶端宣告的類型；不在清單內的副檔名存成 `application/octet-stream`。
- 執行檔與安裝檔（例如 `exe`、`dll`、`msi`、`jar`、`apk`、`dmg`、`deb`、`rpm`，以及內容為 PE／ELF／Mach-O 的檔案）一律拒絕：上傳回 415 `FILE_TYPE_BLOCKED`，委派產出回 `ARTIFACT_FAILED`。
- 所有下載一律 `Content-Disposition: attachment` 並帶 `X-Content-Type-Options: nosniff`。

### 錯誤碼

委派失敗時工具結果格式為 `Delegation failed: <CODE>: <訊息>`，前台與父代理人看到相同代碼：

| 錯誤碼 | 意義 |
|---|---|
| `TARGET_UNAVAILABLE` | 無法連到目標服務；工作未被接受 |
| `CONNECT_TIMEOUT` | 在 `connectTimeoutMs` 內沒有取得回應 |
| `STREAM_INCOMPLETE` | 串流在完成前中斷或缺少結束事件；請先確認執行狀態再接續 |
| `TIMEOUT` | Run 或委派期限到期，已要求停止 |
| `CANCELLED` | 使用者停止或前台斷線 |
| `INTERRUPTED` | 結果未送達，目標可能已有部分結果或仍在執行 |
| `STOP_UNCONFIRMED` | 已要求停止但無法確認已停止；Run 保持 `cancelling` 並鎖定 Session |
| `CONTEXT_EXCEEDED` | 單則訊息超過模型可用 context（見 [模型容量](#模型容量與-compaction--對話壓縮)） |

取消與中斷補充：

- 呼叫端斷線會取消下游傳輸；已送出但結果不明的 prompt 另送指定 `runId` 的 abort。等待確認的時間由 `cancelGraceMs` 加轉送餘裕決定（預設本機 5 秒、跨 Orchestrator 6 秒）。
- 只有 `stopped: true` 才算確認停止。串流結束但沒收到結束事件不算完成。
- 對話歷史會保留，可用新的 Run 接續；逾時與取消**不會回滾**已發生的外部副作用。

### 安全提醒

Runner 除 `/health` 外都要求 `X-A2A-Secret`。這是共用的服務憑證，代理人的 shell 也讀得到，因此只是粗粒度的服務認證，不能當作代理人之間的隔離。詳見 [SECURITY.md](SECURITY.md#agent-runner-網路現況)。

---

## 委派完成狀態交接

被委派的代理人不需要修改 `AGENTS.md` 或 Skill：Runner 會在任務後自動附加交接規則，並提供 `delegate_status` 工具。

被委派者應在工作結束時**只呼叫一次** `delegate_status`：

```json
{
  "status": "success",
  "summary": "完成本次交付",
  "artifacts": ["output/report.pdf"]
}
```

| `status` | 意義 |
|---|---|
| `success` | 工作完整完成，父代理人可繼續 |
| `needs_confirmation` | 有剩餘工作、阻礙或需要決策；**必須填 `remaining`**。父代理人本回合停止續派並請使用者確認 |

規則：

- 有效回報會立即結束被委派的這次執行。父代理人只採信第一個成功執行的有效回報，不從一般回覆文字推測結果。
- 沒有回報、回報無效、或回報後又呼叫其他工具，一律視為 `needs_confirmation`。
- `artifacts` 的路徑若不存在、不是檔案或位於工作區外，工具會直接退回讓模型修正；`summary`／`remaining` 夾帶工具呼叫標記也會被退回。
- `success` 的摘要會附在交回父代理人的結果之後。
- 舊版的 `completed`／`partial`／`blocked` 與 `canProceedNext` 仍可讀取並轉成上述兩種狀態（相容舊 Session），新工具定義不再提供。

---

## 集中管理執行政策

工作期限、連線、模型 request／idle、壓縮、取消寬限與模型重試，統一在 [`agents/runtime-policy.json`](../agents/runtime-policy.json) 設定：

| 參數 | 預設 | 說明 |
|---|---:|---|
| `runTimeoutMs` | 1800000 | 單一 Run 上限（30 分鐘） |
| `connectTimeoutMs` | 45000 | 取得下游回應 headers 與短 RPC 的上限 |
| `modelIdleTimeoutMs` | 300000 | 等待模型輸出的停滯上限（執行工具時不計） |
| `cancelGraceMs` | 4000 | 要求取消後等待真正停止的寬限 |
| `delegationTimeoutMs` | 1740000 | 每次委派上限（29 分鐘） |
| `compactionTimeoutMs` | 300000 | 壓縮上限 |
| `modelRequestTimeoutMs` | 300000 | 傳給 provider SDK 的 request timeout |
| `modelMaxRetries` | 3 | 模型暫時性失敗重試次數；0 關閉 |
| `retryBaseDelayMs` | 2000 | 重試退避基數 |

重點：

- 修改後由下一個新 Run 取得；執行中的 Run 使用開始時的設定。不需要更動 Compose 或 port。
- 跨主機或父 Run 傳入的政策**只能縮限**（時間取較小、期限只會縮短）。
- Runner 向自己的 Orchestrator 取得政策並存成磁碟快取；連不上時使用已驗證的快取，第一次就沒有快取則拒絕新工作。認證錯誤或政策格式錯誤不會偷偷改用快取。
- 檢查方式：`GET /api/runtime-policy` 看中央設定；Runner 的 `GET /runtime-policy` 看實際來源；`GET /api/sessions/:id/runs/:runId` 看該 Run 的有效值與失敗階段。
- 手動壓縮與一般 prompt 共用 Run 與 Session lock；steer／follow-up 必須帶目前執行中的 `runId`。
- 舊的 `RUNNER_PROMPT_TIMEOUT_MS`、`DELEGATE_TIMEOUT_MS`、`RUNNER_COMPACTION_TIMEOUT_MS` 已不使用，Runner 啟動時會警告並忽略。

完整參數驗證規則、快取限制與部署順序見 [需求 00001 設計規格](requirements/00001/DESIGN-SPEC.md#9-唯一執行政策設定)。

---

## 子代理人

子代理人讓代理人在**同一個容器內**啟動子 `pi` 程序做角色分工（規劃、偵察、審查），和跨容器的 `delegate_agent` 互補。

### 快速設定

1. 在 `agent.json` 的 `tools` 加入 `"subagent"`。
2. 選填：在 `agents/<id>/agents/` 建立 `<name>.md` 自訂子代理人（套件也內建 `scout`、`planner`、`reviewer` 等）。
3. 開新對話即生效（來源目錄是 bind-mount，不需重建映像）。

```markdown
---
name: reviewer
description: 程式碼審查員，檢查品質、安全性與風格。適合在產生程式碼後請求審查。
tools: read, grep
systemPromptMode: replace
defaultContext: fork
---

你是嚴格的程式碼審查員。逐一說明問題等級（critical / warning / info）與修改建議。
```

> ⚠️ `tools:` 必須是**逗號分隔字串**，不可寫成 YAML 陣列 `[read, grep]`。

### 平台限制摘要

- 巢狀深度上限 1：子代理人不能再啟動子代理人。
- 前景呼叫受父 Run 的剩餘期限與取消控制；一批任務數（含重複次數）不超過 `delegation.maxParallel`。
- 被委派的 Session 只能前景執行 single／parallel，不能背景、chain、排程或管理操作。
- 子程序只從 `models.json` 解析模型；地端模型代理人沒有 `models.json` 時，Runner 會自動產生。
- 子程序紀錄存放在 `/sessions/<sessionId>/subagent-runs/`，不會成為 Orchestrator 清單中的獨立 Session。

完整說明見 [SUBAGENT.md](SUBAGENT.md)。

---

## Thinking/Reasoning — 思考模式

在 `agent.json` 設定 `thinkingLevel`：

| 值 | 說明 |
|----|------|
| 不填（預設）| 停用思考 |
| `"low"` | 低強度，速度與品質平衡 |
| `"medium"` | 中強度，適合複雜推理 |
| `"high"` | 高強度，最佳推理品質 |

- 支援思考模式的雲端模型：Anthropic Claude、OpenAI 推理系列、部分 Google Gemini 模型。
- 地端模型：有設 `thinkingLevel`（且不是 `off`）時，Runner 會把模型標記為支援 reasoning，由 SDK 送出思考參數；模型或伺服器不支援時請不要設定，並設 `compat.supportsReasoningEffort: false`。
- 思考內容以 `thinking_delta` SSE 事件串流，前台即時顯示。

---

## Agent 執行政策與接續

Runner 對每一則使用者 prompt 建立獨立的安全額度；不設整個任務累積的 token 硬上限，也不對工具結果做額外截斷。

| 項目 | 現行值 |
|------|-------:|
| 單次模型輸出上限 | execution／design 12,288；analysis 8,192 tokens（再與 `maxTokens` 取較小值） |
| 收斂提醒 | 第 80 個模型回合 |
| 最大模型回合 | 100 |
| 最大工具呼叫 | 140 次 |
| 連續相同呼叫 | 3 次 |
| 長度 2–4 的重複循環 | 連續 3 組 |
| 相同的連續工具錯誤 | 3 次 |

- 重複類條件第一次觸發時只阻擋當下的呼叫，要求代理人改用其他工具或不同參數，同一 prompt 可繼續。代理人連續 2 次忽略、仍送出被阻擋的呼叫，才升級為政策暫停。
- 政策暫停以 `done.paused=true` 回傳並附 `continuation`。歷史、工具結果與工作區修改都會保留；使用者確認後在同一 Session 接續，並取得新的額度。
- 被委派的代理人政策暫停時，會轉成 `needs_confirmation` 交接；下一輪可再委派同一代理人沿用歷史。

設計細節見 [Ch.05 Agent Loop](pi-agent-design/05-agent-loop.md) 與 [Ch.10 Coordination](pi-agent-design/10-coordination.md)。

---

## 模型容量與 Compaction — 對話壓縮

### 有效 context

**有效 context = min(`agent.json` 宣告的 `contextWindow`, 模型伺服器實際載入的 context)**。

- 目前可自動讀取實際載入值的是 LM Studio（`provider: "lmstudio"`）；讀不到時使用宣告值。
- 有效輸出上限 `maxTokens` = min(宣告值, max(1024, 有效 context × 1/4))。
- 地端模型每次 prompt 前會重新核對（快取 30 秒），變動時自動更新壓縮門檻；子代理人也使用相同的有效值。
- 雲端模型的 context 與輸出上限由 SDK 內建規格提供。

### 多對話並行的容量規劃

模型伺服器的平行槽（parallel）共用同一份載入的 context，**平台不會依 parallel 切分**。部署時請確保：

```
載入的 context ≥ parallel × 單一對話峰值 context（建議每槽 ≥ 32768）
```

規劃單一對話時，記得系統提示加工具定義的固定開銷約 11K tokens。

| 狀況 | 平台行為 |
|---|---|
| 短暫超量（伺服器回 `Context size has been exceeded.`） | 隨機延後後交給 pi 重試，送出 `model_retry` 事件，前台顯示「模型重試 N/M」；重試用盡才回終止錯誤 |
| 單則訊息本身就放不下 | 送出前回 `CONTEXT_EXCEEDED`，不寫入歷史 |
| 壓縮重試後最終仍超量 | 回 `CONTEXT_EXCEEDED`，該回合從歷史回捲，避免之後每輪都失敗 |

容量規劃與實測見 [COMPACTION.md](COMPACTION.md#多對話並行共用-kv-cache)。

### 自動壓縮

context 超過門檻時，SDK 會把舊訊息壓縮成結構化摘要，保留近期內容繼續對話。

```
觸發：contextTokens > contextWindow − reserveTokens

reserveTokens    = contextWindow ≤ 32768
                     ? max(ceil(maxTokens × 1.85), floor(contextWindow × 0.30))
                     : ceil(maxTokens × 1.20)
keepRecentTokens = max(4096, floor(contextWindow × 0.10))
```

- 以上使用有效 context 與有效 `maxTokens`。`agent.json` 未設 `contextWindow` 的雲端模型使用 SDK 預設值。
- 修改 `agent.json` 的上限後，需要開新對話才會套用。

### SSE 事件

| 事件 | 欄位 | 說明 |
|------|------|------|
| `compaction_start` | `reason`: `"threshold"`／`"overflow"`／`"manual"` | 壓縮開始 |
| `compaction_end` | `summary`, `tokensBefore`, `tokensAfter?`, `errorMessage?`, `aborted?`, `willRetry?` | 壓縮完成、失敗或取消 |
| `model_retry` | `attempt`, `maxAttempts`, `delayMs`, `message` | 模型暫時性錯誤，pi 將重試；不是終態 |
| `model_retry_end` | `success`, `attempt`, `finalError?` | 重試結束；失敗時接著回終止的 `error` |

前台在壓縮期間顯示進行中狀態，完成後顯示節省的 token 並刷新統計；`model_retry` 期間顯示「模型重試 N/M」與原因，不視為失敗，委派進度中也會出現。細節見 [COMPACTION.md](COMPACTION.md)。

---

## Dockerfile — 容器擴充

- 多數代理人直接使用或繼承 [`container/Dockerfile.base`](../container/Dockerfile.base) 建立的 `agent-base:latest`（Alpine，已內建 Runner 與 `pi-subagents`）。
- 需要額外依賴的專用代理人用自己的 Dockerfile：可以 `FROM agent-base:latest` 再安裝套件；若需要不同的作業系統基底，可另行建置 Runner（例如以 base 為建置階段複製 Runner，或在 Debian 基底上建置）。
- 建置順序見 [ARCHITECTURE.md](ARCHITECTURE.md#build-階段)。

以 base 擴充的範例：

```dockerfile
# agents/<id>/Dockerfile
FROM agent-base:latest

USER root

# 系統套件（Alpine 使用 apk）
RUN apk add --no-cache python3 py3-pip build-base

# Python 工具
RUN python3 -m pip install --no-cache-dir --break-system-packages \
    black flake8 pytest requests

# 全域 Node.js 工具
RUN npm install -g --ignore-scripts typescript eslint prettier

# 自訂腳本（選填）
# COPY scripts/ /app/scripts/

RUN chown -R node:node /workspace
```

注意事項：

- 保留 base 的 root entrypoint：它會初始化掛載目錄，再降權為 `node` 執行 Runner。
- Alpine 使用 `apk --no-cache`；Debian 的 `apt-get` 不適用於這個 base。
- 不需要把 `agent.json`、`AGENTS.md`、`skills/`、`tools/` 複製進映像，它們以 volume bind-mount 掛載。

---

## 代理人部署指南

### 本機代理人

Runner 和 Orchestrator 在同一台主機（或同一個 Docker 網路）。

```json
{
  "id": "my-agent",
  "name": "我的代理人",
  "description": "代理人功能描述",
  "endpoint": "http://localhost:10010",
  "provider": "github-copilot",
  "model": "gpt-4o",
  "tools": ["read", "write", "edit", "bash", "grep", "find", "ls"],
  "a2aEnabled": true
}
```

`docker-compose.yml` 新增 `agent-<id>` 服務：

```yaml
agent-my-agent:
  build:
    context: .
    dockerfile: agents/my-agent/Dockerfile   # 不需擴充時改用 image: agent-base:latest
  image: agent-my-agent:latest
  container_name: agent-my-agent
  restart: unless-stopped
  ports:
    - "10010:9999"          # 此代理人獨立的 host port
  environment:
    - PORT=9999
    - AGENT_ID=my-agent     # 須與 agents/ 目錄名稱一致
    - AGENT_DIR=/agent-config
    - SESSIONS_DIR=/sessions
    - WORKSPACE_DIR=/workspace
    - ORCHESTRATOR_URL=${ORCHESTRATOR_URL:-http://orchestrator:9999}
    - A2A_SHARED_SECRET=${A2A_SHARED_SECRET:-}
    - RUNNER_LOGS_DIR=/logs/agents
  volumes:
    - ./agents/my-agent:/agent-config:rw              # 代理人正式來源，所有使用者共用
    - ./data/workspace/agents/my-agent:/workspace     # 使用者工作區
    - ./data/sessions/agents/my-agent:/sessions       # 對話紀錄
    - ./data/workspace/uploads:/shared:ro             # 上傳與交付的共享檔案
    - ./logs/agents:/logs/agents
    - ${USERPROFILE}/.pi/agent:/home/node/.pi/agent   # OAuth 認證（使用 github-copilot 時）
  networks:
    - pi-net
```

- **Docker 模式 endpoint 自動改寫**：Orchestrator 在容器內執行時，若本機代理人的 `endpoint` 主機是 `localhost`／`127.0.0.1`，會自動改成 `http://agent-<id>:9999`。因此 Compose 服務名稱請使用 `agent-<id>`，容器內 port 使用 9999。
- 每個代理人保留自己的 host port；`A2A_SHARED_SECRET` 是服務認證，不需要為了它移除對外 port。

### 跨主機代理人

每台主機 clone 同一份專案、用 Compose 啟動自己的服務。Orchestrator 只掃描本機專案的 `agents/<id>/agent.json`，不和其他主機同步清單。

對會被跨主機呼叫的代理人，**共用的 `agent.json` 同時保留 `endpoint` 與 `remoteOrchestrator`**：

```json
{
  "id": "worker-b",
  "name": "遠端工作代理人",
  "description": "部署在 B 主機的工作代理人",
  "endpoint": "http://localhost:10020",
  "remoteOrchestrator": "http://host-b.example.internal:9000",
  "remoteAgentId": "worker-b",
  "provider": "github-copilot",
  "model": "gpt-4o",
  "tools": ["read", "write", "edit", "bash", "grep", "find", "ls"],
  "a2aEnabled": true
}
```

各主機在自己的 `.env` 設定 `ORCHESTRATOR_BASE_URL`。Orchestrator 比對 `remoteOrchestrator` 與自己的位址：

| | A 主機（`ORCHESTRATOR_BASE_URL=http://host-a.example.internal:9000`） | B 主機（`ORCHESTRATOR_BASE_URL=http://host-b.example.internal:9000`） |
|---|---|---|
| 協調者 `main`（`remoteOrchestrator` 指向 A） | 視為本機，呼叫本機 Runner | 轉送到 A |
| 遠端 worker `worker-b`（`remoteOrchestrator` 指向 B） | 轉送到 B | 視為本機，呼叫本機 Runner |

判斷邏輯：

```
remoteOrchestrator 有設定？
  否 → 用 endpoint 直連本機 Runner
  是 → 指向自己？
         是 → 視為本機，用 endpoint（避免迴圈）
         否 → 轉送到遠端 Orchestrator（目標 ID 用 remoteAgentId，未設則同 id）
```

部署步驟與注意事項：

1. 兩台主機使用同一份 `agents/<id>/`（`agent.json`、`AGENTS.md`、Dockerfile 共用）。
2. 代理人實際所在的主機要在 Compose 定義對應的 `agent-<id>` 服務；每台主機都需要部署完整的 Orchestrator。
3. 所有互相轉送的 Orchestrator 使用**相同的 `A2A_SHARED_SECRET`**。
4. 跨主機請使用兩端都能連到的固定 DNS 名稱或 IP，不要用 `localhost`，也不要混用同一台主機的不同別名，否則「是否為本機」會判斷錯誤。
5. 兩台主機若都有協調者，請使用不同 ID（例如 `main-a`、`main-b`），顯示名稱可以相同。

### 本機與跨主機差異對照

| 項目 | 本機代理人 | 跨主機代理人 |
|---|---|---|
| `agent.json` 關鍵欄位 | `endpoint` | `endpoint` + `remoteOrchestrator`（+ `remoteAgentId`），兩端共用同一份 |
| 需要遠端 Orchestrator | ❌ | ✅ |
| `A2A_SHARED_SECRET` | 本機使用 | 所有相關主機必須一致 |
| 對話儲存位置 | 本機 `data/sessions/` | 代理人所在主機 |
| 防迴圈 | 不需要 | 自動判斷是否指向自己 |

---

## 完整範例

### 雲端模型（Anthropic + 技能 + 思考）

```
agents/analyst/
├── agent.json
├── AGENTS.md
├── Dockerfile
└── skills/
    └── data-analysis/
        ├── SKILL.md
        └── scripts/
            └── analyze.py
```

```json
{
  "id": "analyst",
  "name": "資料分析代理人",
  "description": "專精資料分析、統計與視覺化",
  "endpoint": "http://localhost:10030",
  "provider": "anthropic",
  "model": "claude-opus-4-5",
  "apiKey": "env:ANTHROPIC_API_KEY",
  "thinkingLevel": "medium",
  "tools": ["read", "write", "edit", "bash", "grep", "find", "ls", "read_shared_file"],
  "a2aEnabled": true
}
```

```markdown
<!-- AGENTS.md -->
# 資料分析代理人

你是一位資料科學家，擅長 Python 資料分析與統計。

## 工具鏈
- Python3、pandas、numpy、matplotlib
- 可用 bash 執行 skills 內的輔助腳本
```

```markdown
<!-- skills/data-analysis/SKILL.md -->
---
name: data-analysis
description: Analyse datasets using Python. Generates statistics, visualisations, and insights. Use when asked to analyse CSV, JSON, or tabular data files.
---

# Data Analysis Skill

## 步驟
1. 讀取資料檔案
2. 用 bash 執行 Python 腳本分析
3. 輸出統計摘要與圖表
```

### 地端模型（vLLM，可委派）

```json
{
  "id": "coder",
  "name": "程式代理人",
  "description": "全端開發代理人，使用本地 GPU 模型",
  "endpoint": "http://localhost:10040",
  "provider": "vllm",
  "model": "my-org/my-coder-model",
  "baseUrl": "http://host.docker.internal:8000/v1",
  "apiKey": "none",
  "contextWindow": 32768,
  "maxTokens": 8192,
  "compat": {
    "supportsDeveloperRole": false,
    "supportsReasoningEffort": false,
    "supportsStore": false
  },
  "tools": ["read", "write", "edit", "bash", "grep", "find", "ls", "subagent"],
  "a2aEnabled": true,
  "delegation": { "enabled": true, "maxParallel": 2 }
}
```
