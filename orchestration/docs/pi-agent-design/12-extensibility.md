# Ch.12 — Skills、Custom Tools 與 Hooks

教學來源：[ch12-extensibility.md](../claude-code-from-source/book/ch12-extensibility.md)

## 本章判定

**部分符合。** Reference deployment 已有多個 Agent/Skill profiles，pi ResourceLoader 支援 AGENTS/Skills/Prompts/Extensions，custom tools 也可動態載入；但 hooks、snapshot trust model、來源優先序與契約 lint 尚未完成。

## 教學原則

- Skills 提供內容／能力；Hooks 控制生命週期與政策，兩者不能混為一談。
- Skill 兩階段載入：先 metadata，觸發時再載全文。
- 多來源有明確優先序。
- frontmatter 是可驗證契約。
- 對外部來源建立 MCP/security boundary。
- Hook 配置在 consent 時 snapshot，避免 TOCTOU。
- blocking exit code 必須刻意且明確。
- deny/security policy 優先於 behavior hook。

## 現有擴充點

| 類型 | 實作 |
|---|---|
| Agent instructions | `agents/<id>/AGENTS.md` |
| Skills | `agents/<id>/skills/*/SKILL.md` |
| Prompt templates | `agents/<id>/prompts/*.md` |
| Agent definitions | `agents/<coordinator-id>/agents/*.md` |
| Custom tools | `agents/<id>/tools/*.js|mjs` |
| pi extensions | loop guard、progress、final guard、pi-subagents |
| Resource wrappers | OperationalResourceLoader、SecureResourceLoader |

## 符合項目

- 所有 Skill 具基本 YAML frontmatter、name、description。
- ResourceLoader 可將安全與操作提示 append 到 system prompt。
- ResourceLoader 會注入 per-user cwd 與共享 Agent 來源的寫入影響。
- Extension hook 已用於 model/tool/session lifecycle。
- Skills 與 Agent 分目錄，領域責任清楚。

## 需補強／缺陷

- `/agent/skills` 使用 regex 解析 frontmatter，無法正確處理 YAML block scalar。
- 沒有統一 JSON Schema 檢查 trigger、name uniqueness、引用工具、路徑與版本。
- custom tool import error 只 warning；安全／必要工具缺失時仍啟動。
- Agent source 在 Compose 中以 read-write 掛載且由所有使用者共用；模型可經 workspace symlink 修改 Skill、Prompt、Tool 或 Agent 設定，缺少變更審批、版本快照與回滾。
- 未定義 global/project/user/agent 等多來源優先序與 deny precedence。
- Skills 在 Session 啟動載入後的 snapshot／熱更新行為未正式化。
- 沒有 user-configurable hook runner、hook timeout、exit semantics、output budget。
- Reference profiles 中存在過大的 `AGENTS.md`／Skill，違反漸進揭露。
- Reference profiles 中存在 identity copy/paste、dead capability 與測試 Skill 混入，顯示缺少 lint。
- Skill 內 shell 指令可能成為隱藏工具權限提升。

## 建議配置

- 建立 `agent-manifest.schema.json`、`skill.schema.json`、`tool.schema.json`。
- CI 執行：唯一名稱、引用存在、frontmatter YAML、檔案大小、禁止秘密、禁止危險命令 policy。
- 常駐 AGENTS 只保留角色、硬邊界、路由；長 API/範例移到 `references/`。
- Session 建立時保存 resource snapshot hash。
- 若導入 Hooks，僅允許已簽章／管理者核准來源，設 timeout、輸入 schema、輸出上限與 blocking code。

## 驗收

- 任一 Skill 引用不存在工具時 CI 失敗。
- 必要 extension/tool 載入失敗時 readiness 失敗。
- Session 中途修改 Skill 不會造成未經同意的 TOCTOU。
- Security deny 永遠優先於 Skill/Hook allow。
- 常駐 Prompt 大小及每個 Skill 載入 token 可量測。
