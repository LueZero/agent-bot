# 代理人

> 本文件保留為 Agent 建立與 `agent.json`／AGENTS／Skills／Tools 的操作參考。設計符合度、缺陷與後續契約以 [`pi-agent-design/README.md`](pi-agent-design/README.md) 為索引，主要對應 [Ch.01](pi-agent-design/01-architecture.md)、[Ch.02](pi-agent-design/02-bootstrap.md)、[Ch.06](pi-agent-design/06-tools.md)、[Ch.08](pi-agent-design/08-sub-agents.md)、[Ch.12](pi-agent-design/12-extensibility.md)。本文範例不代表已具備 permission、sandbox 或 approval enforcement。

本文說明如何在 `agents/<id>/` 目錄下完整配置一個 pi 代理人，涵蓋模型設定、系統提示、技能、自訂工具與容器擴充。

## 平台政策與代理人文件的分界（現行設計）

`AGENTS.md` 只描述該代理人的領域職責、允許範圍、專案知識與交付規格。安全邊界、專業作業與確認規範、Skill 啟用、agent loop 限制、sampling 與觀測日誌都由 Runner 統一提供，不應複製到各代理人的 `AGENTS.md`。工具特有操作方式由英文工具定義表達；代理人有額外領域需求時再自行補充。

Runner 建立 session 時以 `SecureResourceLoader(OperationalResourceLoader(DefaultResourceLoader))` 組裝資源。`SecureResourceLoader` 將 `SECURITY_BOUNDARY` 放在附加提示詞第一項；其後固定注入目前已驗證的 userId、`/workspace/<userId>/agent-config` cwd 與相對路徑基準，再接原有附加內容、`PLATFORM_RESPONSIBILITY_HINT`，以及僅在具有 `read` 時加入的 `SKILL_ACTIVATION_HINT`。平台不注入共享檔案工具的具體呼叫提示。

Skill 仍由開發該代理人的團隊維護，平台不修改 Skill。新增代理人時應專注填寫職責與工具 allowlist，避免把平台規則重複寫入代理人描述。

### agent.json Sampling 選項

`temperature` 與 `topP` 是選填覆寫值：

```json
{
  "temperature": 0.2,
  "topP": 1
}
```

未設定時，平台依任務分類採用 execution `0.1`、analysis `0.2`、design `0.3`，`topP` 均為 `1`。通常保留平台預設；只有經過相同案例重複測試後才建議對單一代理人覆寫。

---

## 新增代理人（快速流程）

1. 建立 `agents/<id>/`，加入 `agent.json`（`endpoint` 填實際 Agent Runner URL）
2. 建立 `agents/<id>/AGENTS.md`（系統提示）
3. 建立 `agents/<id>/Dockerfile`（`FROM agent-base:latest` + 自訂擴充）
4. `docker-compose.yml` 新增 `agent-<id>` 服務，設定 `AGENT_ID`、image/build 與選用的 host port
5. 重啟 Orchestrator（自動掃描新代理人，無需其他設定）

### 動態委派與多主機部署

Main 在委派前呼叫 `list_agents`，從目前的 Orchestrator 取得登錄 ID、名稱、`description` 與本機／遠端標記。新增代理人時請填寫可供路由判斷的能力摘要，不用修改 Main 的 `AGENTS.md`。其他協調者可在自己的 `tools` 加入 `list_agents`、`delegate_agent`；接收委派並回報結果的代理人啟用 `delegate_status`。

每台主機可以 clone 同一份專案，並用 Compose 啟動自己的服務。Orchestrator 只掃描這份專案的 `agents/<id>/agent.json`；不向其他主機同步名單。清單代表已登錄，不代表容器正在執行。

| 共用定義與部署設定 | A 主機 | B 主機 |
| --- | --- | --- |
| 本機 `.env` 的 `ORCHESTRATOR_BASE_URL` | `http://host-a.example.internal:19000` | `http://host-b.example.internal:19000` |
| `main` 的 `remoteOrchestrator` 指向 A | 呼叫本機 Main runner | 轉送到 A |
| `odt` 的 `remoteOrchestrator` 指向 B | 轉送到 B | 呼叫本機 ODT runner |

對會被跨主機呼叫的代理人，在共用 `agent.json` 保留本機 runner 的 `endpoint`，並用 `remoteOrchestrator` 指定它所在的 Orchestrator；必要時用 `remoteAgentId` 對應遠端名稱。各台主機在自己的 `.env` 設定 `ORCHESTRATOR_BASE_URL`。自身位址與代理人設定的 hostname、port 相符時，清單及路由都視為本機；不相符就轉送。跨主機請使用兩端能連到的固定 DNS 名稱或 IP，不要使用 `localhost`，也不要混用同一台主機的不同別名。

兩台主機若都有協調者，請使用不同代理人 ID（例如 `main-a`、`main-b`），顯示名稱可以相同。同行 Orchestrator 使用一致的 `A2A_SHARED_SECRET`。`a2aEnabled` 只控制能否被委派；一個不接受委派的代理人仍可用 `delegate_agent` 呼叫其他允許接收的代理人。

---

## 目錄結構

```
agents/<id>/
├── agent.json           # 必填：模型、工具、基本設定
├── AGENTS.md            # 必填：系統提示（附加到 pi 預設 system prompt 之後）
├── Dockerfile           # 必填：容器映像（繼承 base）
├── agents/              # 選填：子代理人定義（pi-subagents 自動探索）
│   └── <name>.md        # 子代理人定義：frontmatter + 系統提示
├── prompts/             # 選填：提示詞模板（/指令 快速展開）
│   └── <name>.md        # 檔名即指令名，支援 YAML frontmatter
├── skills/              # 技能目錄（按需載入的能力包）
│   └── <skill-name>/
│       ├── SKILL.md     # 必填：YAML frontmatter + 技能說明
│       └── scripts/     # 選填：輔助腳本
└── tools/               # 自訂工具目錄（Runner 啟動時自動載入）
    └── <tool>.js        # ESM 格式，export default ToolDefinition | ToolDefinition[]
```

---

## 模型配置指南

所有模型設定都在 `agent.json`，**不需要任何環境變數**。換模型只需修改 `agent.json`，重啟容器即生效。

### 雲端 vs 地端：兩條路徑

```
agent.json 必須存在且包含 provider + model，缺少任一欄位直接拋錯（無預設值）。

agent.json 有 "baseUrl"？
  是 → 地端模型路徑：
       Runner 直接構造 Model 物件
       provider 欄位是識別字串（vllm / ollama / lmstudio...），不需在 SDK 登錄
       apiKey: "none" → 存入 local-no-auth placeholder，不報錯
  否 → 雲端模型路徑：
       Runner 呼叫 SDK getModel(provider, model)
       provider / model 不在 SDK 支援清單內 → 直接拋錯，不 fallback
       apiKey 優先順序：agent.json > env var > SDK 內建 OAuth
```

### 雲端 Provider 一覽

| `provider` 值 | 服務商 | 認證方式 |
|---|---|---|
| `github-copilot` | GitHub Copilot | OAuth（登入後存 `~/.pi/agent/auth.json`）|
| `anthropic` | Anthropic | API Key |
| `openai` | OpenAI | API Key |
| `google` | Google Gemini | API Key |
| `groq` | Groq | API Key |
| `openrouter` | OpenRouter | API Key（可路由多種模型）|
| `deepseek` | DeepSeek | API Key |
| `xai` | xAI Grok | API Key |
| `mistral` | Mistral | API Key |

### 地端 Provider（需設 baseUrl）

| `provider` 值 | 軟體 | 預設 baseUrl |
|---|---|---|
| `vllm` | vLLM | `http://<host>:8000/v1` |
| `ollama` | Ollama | `http://host.docker.internal:11434/v1` |
| `lmstudio` | LM Studio | `http://host.docker.internal:1234/v1` |

> `provider` 值是**自由字串**，只用於識別，不需在 SDK 登錄。

### apiKey 寫法

| 情境 | `apiKey` 值 | 效果 |
|---|---|---|
| GitHub Copilot OAuth | 不填 | 從 `~/.pi/agent/auth.json` 讀取 OAuth token |
| API Key 藏 env | `"env:ANTHROPIC_API_KEY"` | Runner 啟動時從環境變數讀取 |
| 地端模型不需 key | `"none"` | 存入 `local-no-auth` placeholder |
| 直接寫死（不建議） | `"sk-..."` | 直接使用，不進 env，但**會進版控** |

---

## agent.json 欄位參考

```json
{
  "id": "my-agent",              // 必填，須與 agents/ 目錄名稱一致
  "name": "我的代理人",           // 必填，前台顯示名稱
  "description": "功能說明",      // 顯示於 AgentsPage 及 delegate_agent 工具描述
  "endpoint": "http://localhost:xxx",  // 本機必填：Agent Runner URL

  // ── 模型設定 ──────────────────────────────────────────────────────────────
  "provider": "github-copilot",  // 雲端 SDK 值 或 地端自由字串
  "model": "gpt-4o",             // 模型 ID
  "baseUrl": "http://...",       // 地端模型必填（設置後走 openai-completions 路徑）
  "apiKey": "none",              // "none" / "env:VAR_NAME" / 直接填值

  // ── 地端模型微調（雲端模型不需設定，SDK 自動帶出）─────────────────────────
  // 雲端模型（github-copilot / anthropic / openai 等）的 contextWindow / maxTokens
  // 由 SDK 內建 model definition 自動提供，設定這兩欄不會有作用。
  // 地端模型（有 baseUrl）SDK 不知道模型規格，必須手動填寫。
  "contextWindow": 32768,        // 地端：context 最大 token（預設 32768）
  "maxTokens": 8192,             // 地端：單次輸出最大 token（預設 8192）
  "compat": {
    "supportsDeveloperRole": false,    // vLLM/Ollama 通常需設 false
    "supportsReasoningEffort": false,  // 非推理模型設 false
    "supportsStore": false,            // vLLM/Ollama 通常需設 false
    "supportsStrictMode": true,        // 不支援 strict tool schema 時設 false
    "maxTokensField": "max_tokens"     // 舊版伺服器改用 max_tokens
  },

  // ── 思考/推理模式 ─────────────────────────────────────────────────────────
  // 僅 Anthropic Claude、OpenAI o 系列、部分 Google 模型支援
  // vLLM/Ollama 地端模型請勿設定（compat.supportsReasoningEffort: false 時自動忽略）
  "thinkingLevel": "low",        // "low" | "medium" | "high" — 不填表示停用

  // ── 工具控制 ──────────────────────────────────────────────────────────────
  "tools": ["read", "write", "edit", "bash", "grep", "find", "ls", "delegate_agent", "delegate_status"],
  "excludeTools": [],            // 排除特定工具
  "noTools": null,               // "all" 停用所有 | "builtin" 只停用內建

  // ── 協作設定 ──────────────────────────────────────────────────────────────
  "a2aEnabled": true,            // 是否可被 delegate_agent 委派
  "remoteOrchestrator": "http://...",  // 跨主機必填
  "remoteAgentId": "same-or-different" // 跨主機時遠端代理人 ID
}
```

---

## AGENTS.md — 系統提示

`AGENTS.md` 是代理人的系統提示內容。容器內的可寫共享來源位於 `/agent-config`；
Runner 會將來源項目連結至目前使用者的 `agentDir`，再由 SDK 的
`DefaultResourceLoader` 載入並**附加在 pi 預設系統提示之後**。

- SDK 的 `cwd` 與 `agentDir` 都是 `/workspace/<userId>/agent-config`
- SDK 同時掃描 `cwd` 及其父目錄下的 `AGENTS.md`，全部依路徑順序拼接
- 不同於 `~/.pi/agent/SYSTEM.md`（完整取代預設提示），`AGENTS.md` 是**追加**
- 支援 Markdown，包含任意指引、工作目錄說明、程式碼規範等

```markdown
# 代理人名稱

你是...（角色定義）

## 能力說明
- ...

## 工作目錄
工作目錄是目前使用者的隔離 workspace；Agent profile 的第一層原始目錄會保留名稱直接呈現，例如 `app/`、`src/` 或自訂的 domain directory。

## 程式碼規範
1. ...
```

此處的「隔離 workspace」是指 session 的 `cwd`、`agentDir` 與平台工具依 `userId` 分流；不是完整的 filesystem sandbox 保證。目前同一 Agent Runner 仍可能掛載多個使用者資料，built-in shell／檔案工具也可能繞過 user path helper。`SecureResourceLoader` 會在模型政策層禁止跨使用者存取，但真正的強制隔離仍須由工具、掛載、容器與 Orchestrator ownership 驗證共同完成。詳見 [SECURITY.md](SECURITY.md) 與 [ARCHITECTURE.md](ARCHITECTURE.md#volume-缺陷)。

> `agent.json` 的 `description` 欄位是給**其他代理人看的**（顯示於前台 + `delegate_agent` 工具說明），不會進入自己的 context。

---

## Skills — 技能

技能是**按需載入**的能力包，遵循 [Agent Skills 標準](https://agentskills.io/specification)。

### 工作原理

1. Runner 啟動時，`DefaultResourceLoader` 掃描 `agentDir/skills/` 目錄
2. 每個技能的 **name + description 注入系統提示**（XML 格式），模型知道有哪些技能可用
3. 模型遇到相關任務時，用 `read` 工具讀取完整 `SKILL.md`，再依指引執行
4. **任何模型都支援技能**，包含 vLLM/Ollama 地端模型——技能是純文字指引，模型只需能夠讀檔並遵循指令

### SKILL.md 格式（必須含 YAML frontmatter）

```markdown
---
name: skill-name
description: 技能功能說明及使用時機。越具體越好，模型靠這段決定何時載入技能。
---

# Skill Title

說明內容...

## 步驟

1. ...
2. ...
```

**frontmatter 規則：**

| 欄位 | 必填 | 說明 |
|------|------|------|
| `name` | ✅ | 1–64 字元，小寫英數 + 連字號，如 `code-review` |
| `description` | ✅ | 最多 1024 字元，**缺少此欄位技能將被跳過不載入** |
| `license` | — | 授權說明 |
| `compatibility` | — | 環境需求（最多 500 字元）|
| `allowed-tools` | — | 空白分隔的預先允許工具清單 |
| `disable-model-invocation` | — | `true` 時隱藏於 system prompt，只能用 `/skill:name` 呼叫 |

### 目錄結構範例

```
agents/coder/skills/
└── code-review/
    ├── SKILL.md          # 必填：frontmatter + 技能說明
    └── scripts/          # 選填：輔助腳本（模型可用 bash 執行）
        └── lint.sh
```

### 新增技能

1. 在 `agents/<id>/skills/<skill-name>/` 建立目錄
2. 建立 `SKILL.md`，**必須含正確 YAML frontmatter**
3. Rebuild + 重啟容器即生效（Runner 啟動時重新掃描）

---

## Custom Tools — 自訂工具

Runner 啟動時自動掃描 `agentDir/tools/*.js`，以 ESM 格式載入。

### 工具檔格式

```js
// agents/<id>/tools/my_tool.js
import { Type } from 'typebox';   // typebox 在 node_modules 可用

export default {
  name: 'my_tool',
  label: 'My Tool',
  description: 'LLM 看到的工具說明（影響 AI 何時選用此工具）',
  promptSnippet: 'my_tool(param) → result',  // 顯示於 Available tools 清單
  parameters: Type.Object({
    param: Type.String({ description: '參數說明' }),
  }),
  async execute(toolCallId, params, signal) {
    // signal 是 AbortSignal，長時間操作需定期檢查
    return {
      content: [{ type: 'text', text: '工具回傳結果（模型看到）' }],
      details: { /* 結構化資料，供 UI 顯示，不影響模型 */ },
    };
  },
};
```

### 支援匯出多個工具

```js
// 同一檔案匯出多個工具
export default [tool1, tool2, tool3];
```

### 內建工具名稱（`agent.json` → `tools` 陣列）

| 名稱 | 功能 |
|------|------|
| `read` | 讀取檔案 |
| `write` | 寫入新檔案 |
| `edit` | 編輯現有檔案（diff-based）|
| `bash` | 執行 shell 命令 |
| `grep` | 全文搜尋 |
| `find` | 查找檔案 |
| `ls` | 列出目錄 |
| `delegate_agent` | 委派子任務給其他代理人（系統自動注入）|
| `delegate_status` | 委派對象回報 `success` 或 `needs_confirmation` 結構化狀態（Runner 對所有代理人自動注入）|
| `read_shared_file` | 讀取共享檔案內容；超過 200KB 只回傳前段 |
| `write_workspace_file` | 將內容寫入呼叫者明確指定的 workspace 相對路徑；預設不覆寫，且不決定產出目錄 |
| `link_workspace_file` | 為已由 skill／專案檔案工具寫入指定產出區的 workspace 檔案，取得顯示標記與下載連結 |
| `subagent` | 在容器內 spawn 子代理人進程（需安裝 `pi-subagents`，base image 已預裝）|

---

## 委派完成狀態交接

Main 透過 `delegate_agent` 委派時，runner 會在原始任務後附加本次 A2A 交接協議，不需要修改目標代理人的 system prompt、`AGENTS.md` 或 skill，也不需要前端直接承接委派代理人的詢問。

若本輪含上傳附件，Main 仍只把使用者原文交給 `delegate_agent`；A2A 傳輸層會在本機或遠端檔案解析完成後，將已驗證的 `/shared/...` 路徑以 `[委派附件]` 區塊附加到目標代理人實際收到的提示詞。跨主機使用遠端 FileService 回傳的路徑，不傳來源主機路徑。

所有透過 `delegate_agent` 接收任務的代理人，都應在工作結束時只呼叫一次 `delegate_status`。有效回報會帶 `terminate: true`，由 Pi SDK 立即結束該次委派，不再建立下一個模型回合。Main 只採信成功執行後由 `tool_end.details.delegateStatus` 回傳的第一個有效狀態，不採信尚未驗證的 `tool_start` 參數或一般回覆文字：

- `success`：委派工作完整完成，Main 可繼續處理。
- `needs_confirmation`：有剩餘工作、阻礙或決策需求；Main 本回合停止續派並請使用者確認。

`needs_confirmation` 必須提供 `remaining`。傳輸邊界仍可讀取舊版 `completed`／`partial`／`blocked` 與 `canProceedNext`，並正規化為上述兩種狀態，以支援滾動升級及舊 Session 重播；新工具 schema 不再提供舊欄位。

---

## 子代理人

子代理人讓同一容器內的代理人可以**按角色分工**（規劃師、偵察員、審查員），與 `delegate_agent` 跨容器委派互補。

### 快速設定

1. 在 `agents/<id>/agents/` 建立 `<name>.md`（frontmatter + Markdown 系統提示）
2. 在 `agent.json` 的 `tools` 陣列加入 `"subagent"`
3. 重啟容器（volume bind-mount 即時生效，無需 rebuild image）

### 最小定義範例

```markdown
---
name: reviewer
description: 程式碼審查員，檢查程式碼品質、安全性與風格。適合在生成程式碼後請求審查時使用。
tools: read, grep
model: lmstudio/qwen/qwen3-30b-a3b
systemPromptMode: replace
defaultContext: fork
---

你是嚴格的程式碼審查員。針對變更逐一說明問題等級（critical / warning / info）及修改建議。
```

> ⚠️ `tools:` 必須是**逗號分隔字串**，不可使用 YAML 陣列 `[read, grep]`  
> ⚠️ `model:` 強烈建議填寫；省略時子進程從 `~/.pi/agent/settings.json` 讀取，若未設定則報 `Model not found`

### 多使用者兼容性

- 父 session 的 `userId` 與 workspace 路徑分流不受影響，子代理同樣受平台跨使用者存取政策約束
- `defaultContext: fork` 時子進程繼承父 session 的 `cwd`（含 userId 分隔），不會因 fork 自動取得其他使用者路徑的授權
- 子 session JSONL 存於 `/home/node/.pi/agent/sessions/`（不依 userId 分組），對 Orchestrator 不可見

> 上述為路徑配置與模型政策，不代表子進程已具備作業系統層硬隔離；built-in 工具與容器掛載的已知缺口仍適用。

> 完整說明，請參閱 [SUBAGENT.md](./SUBAGENT.md)。

---

## Dockerfile — 容器擴充

所有代理人容器繼承自 `base`（定義於 `container/Dockerfile.base`），只需在此基礎上追加。

```dockerfile
# agents/<id>/Dockerfile
FROM agent-base:latest

USER root

# ── 安裝系統套件 ──────────────────────────────────────────────────────────────
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip \
    build-essential \
    && rm -rf /var/lib/apt/lists/*

# ── 安裝 Python 工具 ──────────────────────────────────────────────────────────
RUN python3 -m pip install --no-cache-dir --break-system-packages \
    black flake8 pytest requests

# ── 安裝全域 Node.js 工具 ─────────────────────────────────────────────────────
RUN npm install -g --ignore-scripts \
    typescript eslint prettier

# ── 複製自訂腳本（技能輔助工具等）──────────────────────────────────────────────
# COPY scripts/ /app/scripts/
# RUN chmod +x /app/scripts/*.sh

# ── 設定正確的目錄擁有者 ─────────────────────────────────────────────────────
RUN chown -R node:node /workspace

USER node
```

**注意事項：**
- 保持 `USER node`（非 root）確保安全
- 用 `--no-install-recommends` 減小映像大小
- 不需複製 `agent.json` / `AGENTS.md` / `skills/` / `tools/`——這些透過 Docker volume bind-mount（`:rw`）掛載

---

## Thinking/Reasoning — 思考模式

在 `agent.json` 設定 `thinkingLevel`：

```json
{
  "thinkingLevel": "medium"
}
```

| 值 | 說明 |
|----|------|
| 不填（預設）| 停用思考，適合地端 vLLM/Ollama 模型 |
| `"low"` | 低強度，速度與品質平衡 |
| `"medium"` | 中強度，適合複雜推理任務 |
| `"high"` | 高強度，最佳推理品質 |

**支援思考模式的模型：**
- Anthropic Claude 3.5+（`claude-*` 系列）
- OpenAI o1/o3/gpt-5 系列
- Google Gemini 2.5+

**地端模型（vLLM/Ollama）：** 設定 `compat.supportsReasoningEffort: false`，`thinkingLevel` 設定將自動被忽略。

思考內容串流時以 `thinking_delta` SSE 事件傳送，前端 `TraceCard` 即時顯示。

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
// agent.json
{
  "id": "analyst",
  "name": "資料分析代理人",
  "description": "專精資料分析、統計與視覺化的代理人",
  "endpoint": "http://localhost:1234",
  "provider": "anthropic",
  "model": "claude-opus-4-5",
  "apiKey": "env:ANTHROPIC_API_KEY",
  "thinkingLevel": "medium",
  "tools": ["read", "write", "edit", "bash", "grep", "find", "ls"],
  "a2aEnabled": true
}
```

```markdown
<!-- AGENTS.md -->
# 資料分析代理人

你是一位資料科學家，擅長 Python 資料分析與統計。
工作目錄 `/workspace` 是你的分析沙箱。

## 工具鏈
- Python3、pandas、numpy、matplotlib
- 可用 bash 執行 ./scripts/ 下的輔助腳本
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

### 地端模型（vLLM，無思考）

```json
{
  "id": "coder",
  "name": "程式代理人",
  "description": "全棧開發代理人，使用本地 GPU 模型",
  "endpoint": "http://localhost:1234",
  "provider": "vllm",
  "model": "nvidia/Gemma-4-26B-A4B-NVFP4",
  "baseUrl": "http://localhost:1234/v1",
  "apiKey": "none",
  "contextWindow": 32768,
  "maxTokens": 8192,
  "compat": {
    "supportsDeveloperRole": false,
    "supportsReasoningEffort": false,
    "supportsStore": false
  },
  "tools": ["read", "write", "edit", "bash", "grep", "find", "ls"],
  "a2aEnabled": true
}
```

---

## Prompt Templates — 提示詞模板

提示詞模板是 Markdown 檔案，讓使用者在前端輸入 `/指令名` 快速展開完整提示詞。

### 工作原理

1. Runner 啟動時，SDK `DefaultResourceLoader` 自動掃描 `agentDir/prompts/*.md`
2. 前端透過 `GET /api/agents/:id/prompts` 取得模板清單（name + description）
3. 使用者輸入 `/` 觸發 autocomplete，選擇後補全指令名，可接著輸入參數
4. 傳送給 Runner 時**直接傳原始字串**（如 `/review src/index.ts`），SDK 端自動展開

### SKILL.md 格式

```markdown
---
description: Review staged git changes for bugs and security issues
argument-hint: "[file-or-path]"
---
Review `$1` (or run `git diff --cached` if no argument). Focus on:
- Bugs and logic errors
- Security vulnerabilities (OWASP Top 10)
- Error handling gaps
- Performance concerns
```

**frontmatter 欄位：**

| 欄位 | 說明 |
|------|------|
| `description` | 顯示於 autocomplete（不填則用第一個非空行）|
| `argument-hint` | autocomplete 顯示的參數提示，如 `<PR-URL>` 或 `[file]` |

**參數語法：**

| 語法 | 說明 |
|------|------|
| `$1`, `$2` | 第 1、2 個位置參數 |
| `$@` 或 `$ARGUMENTS` | 所有參數合併 |
| `${1:-預設值}` | 有 arg 1 時用 arg 1，否則用預設值 |
| `${@:2}` | 第 2 個參數起的所有參數 |

### 新增模板

1. 在 `agents/<id>/prompts/` 建立 `<name>.md`
2. 加入 YAML frontmatter（`description` 建議填寫）
3. 重啟容器即生效（bind-mount `:rw`，SDK 在 session 建立時重新掃描）

### API

```
GET /api/agents/:id/prompts
→ [{ name, description, argumentHint }]
```

---

## Agent 執行政策與接續

Runner 對每一則使用者 prompt 建立獨立的執行安全狀態；不設定整個任務的累積 GEN TOKENS 硬上限。Runner 不對 Pi 內建工具結果做第二次截斷，也不對平台／專案自訂工具施加通用截斷或另存完整輸出。

| 項目 | 現行值 |
|------|-------:|
| 單次 provider 輸出 | execution/design 12,288；analysis 8,192 tokens |
| 收斂提醒 | 80 turns（以 `steer` 於下一模型回合前送達）|
| 最大模型回合 | 100 turns |
| 最大工具呼叫 | 140 次 |
| 連續相同呼叫 | 3 次 |
| 長度 2–4 的短循環 | 連續 3 組 |
| 相同連續工具錯誤 | 3 次 |

上表三種重複條件首次觸發時只會阻擋當下呼叫，要求 Agent 反思後改用其他工具或實質不同參數，同一 prompt 可繼續。若 Agent 連續 2 次忽略介入、再送出已被阻擋的呼叫，才升級為政策暫停。

政策型停止以 `done.paused=true` 回傳，並附 `continuation`。Session 歷史、工具結果與工作區修改不會清除；使用者確認後以同一 Session 接續，並取得新的回合／工具安全額度。委派 Agent 政策暫停時會形成 `needs_confirmation` 交接，下一輪可再次委派同一 Agent 沿用歷史。Agent loop 與交接設計見 [Ch.05 Agent Loop](pi-agent-design/05-agent-loop.md) 與 [Ch.10 Coordination](pi-agent-design/10-coordination.md)。

---

## Compaction — 對話壓縮

pi SDK 在 context 超過閾值時自動壓縮舊訊息，以結構化摘要取代，保留近期內容繼續對話。

### 觸發條件

```
contextTokens > contextWindow - reserveTokens（預設 16384）
```

自動壓縮由 SDK 處理，Runner 透過 SSE 發出以下事件：

| 事件 | 欄位 | 說明 |
|------|------|------|
| `compaction_start` | `reason`: `"threshold"` / `"overflow"` / `"manual"` | 壓縮開始 |
| `compaction_end` | `summary`, `tokensBefore`, `tokensAfter?`, `errorMessage?`, `aborted?`, `willRetry?` | 壓縮完成、失敗或取消 |

### 前端建議行為

- `compaction_start`：TraceCard 顯示 `🗜 正在壓縮對話...`（spinner）
- `compaction_end`：顯示 `已壓縮（節省 N tokens）`，可折疊顯示 summary；手動壓縮成功後刷新訊息及 session stats，使 token、保留額度與 active context 工具統計一致

### Runner 中的設定來源

```json
// agent.json 未設定 contextWindow：使用 Pi library default
// agent.json 有設定 contextWindow：Runner 建立 Session 時套用
reserveTokens = contextWindow <= 32768
  ? max(ceil(maxTokens * 1.85), floor(contextWindow * 0.30))
  : ceil(maxTokens * 1.20)
keepRecentTokens = max(4096, floor(contextWindow * 0.10))
```

設定在 Session 建立時一次決定；後續 overhead 反推只用於監控與 `tokensAfter` 估算，不會動態改寫 SettingsManager。修改 `agent.json` 後需建立新 Session 才會採用新壓縮參數。

---

## 代理人部署指南

### 本機代理人

代理人 runner 跑在**同一台機器**（本機開發或同一 Docker 網路）。

```json
// agents/my-agent/agent.json
{
  "id": "my-agent",
  "name": "我的代理人",
  "description": "代理人功c能描述",
  "endpoint": "http://localhost:1234",
  "tools": ["read", "write", "edit", "bash", "grep", "find", "ls"],
  "provider": "github-copilot",
  "model": "gpt-4o",
  "thinkingLevel": "low",
  "a2aEnabled": true
}
```

`docker-compose.yml` 新增通用 `agent-<id>` 服務：

```yaml
agent-my-agent:
  build:
    context: .
    dockerfile: agents/my-agent/Dockerfile
  image: agent-my:latest
  container_name: agent-my
  restart: unless-stopped
  ports:
    - "xxx:9999"          # host port 需與 endpoint 一致
  environment:
    - TZ=Asia/Taipei
    - PORT=9999
    - AGENT_ID=my-agent    # 需與 agents/ 目錄名稱一致
    - AGENT_DIR=/agent-config
    - SESSIONS_DIR=/sessions
    - WORKSPACE_DIR=/workspace
    - ORCHESTRATOR_URL=${ORCHESTRATOR_URL:-http://orchestrator:9999}
    - A2A_SHARED_SECRET=${A2A_SHARED_SECRET:-}
    - RUNNER_LOGS_DIR=/logs/agents
  volumes:
    # 可寫的 Agent 正式來源；所有使用者會共用這份內容
    - ./agents/my-agent:/agent-config:rw
    - ./data/workspace/agents/my-agent:/workspace
    - ./data/sessions/agents/my-agent:/sessions
    - ./data/workspace/uploads:/shared:ro
    - ./logs/agents:/logs/agents
    - ${USERPROFILE}/.pi/agent:/home/node/.pi/agent
  networks:
    - pi-net
```

Runner 建立或還原 Session 時，會建立真正可寫的
`/workspace/<userId>/agent-config`，並將 `/agent-config` 的第一層內容逐一以
symlink 保留原名呈現在其中，例如 `app -> /agent-config/app` 或
`src -> /agent-config/src`。`output/`、`files/`、`temp/` 是使用者自己的
實體目錄。Pi SDK 的 `cwd` 與 `agentDir` 都指向這個使用者目錄。

來源 volume 使用 `:rw`，所以經 symlink 修改 `app/src`、skills 與設定時會
直接回寫共享的 `agents/<id>`；Runner 會在 system prompt 明確提示這項共享影響。
模型在 cwd 根目錄產生其他檔案，則只會留在該使用者的目錄。保留名稱已有
普通檔案、普通目錄或指向其他來源的 symlink 時，Runner 會回報衝突而不覆蓋。
舊版由 Runner 建立且指回正式來源的 `project` symlink，會在初始化時移除；
一般同名檔案或目錄不會被刪除。

> **Docker 模式 endpoint 自動改寫**：容器內偵測到 `/.dockerenv` 時，`localhost:8003` 自動改寫為 `http://agent-my:9999`（Bridge 網路內部名稱）。

---

### 跨主機代理人

代理人 runner 跑在**另一台機器**（或另一個獨立的 Orchestrator 實例）。  
`agent.json` 可同時包含 `remoteOrchestrator` 和 `endpoint`，兩個專案共用同一份檔案。

```json
// agents/remote-agent/agent.json（兩個專案共用同一份上版控）
{
  "id": "remote-agent",
  "name": "遠端範例代理人",
  "remoteOrchestrator": "http://localhost:xxx",  // 遠端 Orchestrator URL
  "remoteAgentId": "remote-agent",
  "endpoint": "http://localhost:xxx",            // Agent Runner URL
  "tools": ["read", "write", "edit", "bash", "grep", "find", "ls"],
  "provider": "github-copilot",
  "model": "gpt-4o",
  "a2aEnabled": true
}
```

**`remoteOrchestrator` vs `endpoint` 自動判斷邏輯：**

```
Orchestrator 收到請求建立 SESSION
  ↓
  remoteOrchestrator 存在？
    是 → isSelf（指向自己）?
              是 → 跨過，改用 endpoint（不造成迴圈）
              否 → 轉發到遠端 Orchestrator
    否 → 直接用 endpoint 呼叫 Agent Runner
```

這表示同一份 `agent.json` 在不同 Orchestrator 機器上跑出不同行為：

| 專案 | PORT | remoteOrchestrator | 判斷結果 |
|---|---|---|---|
| Pi | 9000 | localhost:9001 | 9001 ≠ 9000 → 轉發到 遠端站點 |
| 遠端站點 | 9001 | localhost:9001 | 9001 = 9001 → isSelf 跨過，用 endpoint |

**必要步驟：**

1. 建立 `agents/remote-agent/agent.json`（含兩個欄位，共用一份上版控）
2. 建立 `agents/remote-agent/AGENTS.md`（系統提示）
3. 建立 `agents/remote-agent/Dockerfile`
4. `docker-compose.yml` 要已定義對應服務
5. 遠端機器需獨立部署完整 Orchestrator + Agent Runner
6. ⚠️ 兩端 `A2A_SHARED_SECRET` **必須相同**

**A2A 委派 SESSION 共用：**  
`delegate_agent` 使用 `fromSessionId` 讓目標代理人接續同一個 JSONL，保留委派歷史。

---

### 本機 vs 跨主機差異對照

| 項目 | 本機代理人 | 跨主機代理人 |
|---|---|---|
| `agent.json` 關鍵欄位 | `endpoint` | `remoteOrchestrator` + `remoteAgentId` + `endpoint`（共用同一份）|
| 需要 Dockerfile | ✅ | ✅（同一份，共用）|
| 需要遠端 Orchestrator | ❌ | ✅ |
| `A2A_SHARED_SECRET` | 本機使用 | 兩端必須一致 |
| SESSION / 對話儲存位置 | 本機 `data/sessions/` | 遠端機器 |
| `isSelf` 防迴圈機制 | 不需要 | 自動判斷 |
