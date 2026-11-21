# Ch.12 — Skills、自訂工具與 Hooks

這篇說明怎麼替 Agent 增加知識與能力：`AGENTS.md`、Skills、自訂工具、子代理人定義與 pi extension，以及目前缺少的檢查與治理。適合要新增或修改 Agent 設定的人。

對照教材：*claude-code-from-source* Ch.12 Extensibility。

## 本篇重點

- **判定：部分符合。**
- 擴充點齊全：每個 Agent 的 `AGENTS.md`、`skills/`、`tools/`、`agents/` 都能被 pi 的 ResourceLoader 或 Runner 載入。
- 缺少：設定檔的契約檢查（lint）、Hooks 機制、多來源優先序、資源快照，以及共用設定被模型修改的防護。

## 設計原則（教材）

- Skills 提供內容與能力；Hooks 控制生命週期與政策，兩者不要混用。
- Skill 分兩階段載入：先載描述，觸發時才載全文。
- 多個來源要有明確優先序。
- frontmatter 是可驗證的契約。
- 對外部來源建立安全邊界。
- Hook 設定在同意時就快照，避免「檢查後被換掉」（TOCTOU）。
- 阻擋型的結束碼必須刻意且明確。
- 拒絕與安全政策永遠優先於行為型 Hook。

## pi 框架提供什麼

- ResourceLoader：載入 `AGENTS.md`、Skills、Prompt 範本與 extension。
- Skills 依描述觸發，按需載入全文。
- Extension 事件可介入模型請求、工具呼叫與 Session 生命週期。
- `pi-subagents` 的子代理人定義檔。

## 本平台怎麼用

| 類型 | 位置 | 說明 |
|---|---|---|
| Agent 指示 | `agents/<id>/AGENTS.md` | 角色、硬邊界、路由規則 |
| Skills | `agents/<id>/skills/*/SKILL.md` | 領域知識與操作步驟 |
| Prompt 範本 | `agents/<id>/prompts/*.md` | pi 支援，範例 Agent 目前未使用 |
| 子代理人定義 | `agents/<id>/agents/*.md` | 範例協調者 `main` 使用 |
| 自訂工具 | `agents/<id>/tools/*.js`、`*.mjs` | 建立 Session 時動態載入 |
| 平台 extension | Runner 內建 | 執行政策（迴圈防護、回合上限）、進度、`pi-subagents` 包裝 |
| 資源包裝 | `OperationalResourceLoader`、`SecureResourceLoader` | 把安全與操作提示附加到 system prompt |

- 每次建立新 Session 時，Runner 會重新讀取 `agent.json` 與 `tools/`，修改後新 Session 即生效。
- 範例協調者 `main` 沒有 `skills/`；路由規則寫在 `AGENTS.md`，並以 `list_agents` 動態查詢可用 Agent。
- 工作目錄 `/workspace/<userId>/agent-config` 同時是 cwd 與 agentDir；Agent 來源以符號連結提供，`output/`、`files/`、`temp/` 是使用者自己的真實目錄。

## 限制與待補

- `/agent/skills` 用正規表示式解析 frontmatter，無法正確處理 YAML 多行字串。
- 沒有統一的 Schema 檢查名稱唯一、引用的工具存在、路徑與版本。
- 自訂工具載入失敗只會警告，必要工具缺失時 Runner 仍會啟動。
- 正式部署以讀寫方式掛載 `agents/<id>` 且由所有使用者共用；模型可能透過工作區符號連結修改 Skill、工具或 Agent 設定，缺少審核、版本快照與回滾。
- 沒有定義全域／專案／使用者／Agent 等多來源的優先序與拒絕優先規則。
- Session 中途修改 Skill 的行為（快照或熱更新）沒有正式定義。
- 沒有使用者可設定的 Hook 執行器，也沒有 Hook 逾時、結束碼語意與輸出上限。
- 部分範例 `AGENTS.md`／Skill 過大，不符合漸進揭露；也有引用不存在工具（例如 `subagent_type`）的 Skill，顯示缺少 lint。
- Skill 內的 shell 指令可能變成隱藏的權限提升。

## 建議方向與驗收

- 建立 `agent-manifest.schema.json`、`skill.schema.json`、`tool.schema.json`。
- CI 檢查：名稱唯一、引用存在、frontmatter 是合法 YAML、檔案大小、不含秘密、不含危險命令。
- 常駐的 `AGENTS.md` 只保留角色、硬邊界、路由；長篇 API 與範例移到 `references/`。
- 建立 Session 時記錄資源快照的雜湊值。
- 若導入 Hooks，只允許簽章或管理者核准的來源，並設逾時、輸入 Schema、輸出上限與阻擋碼。

驗收：

- 任一 Skill 引用不存在的工具時 CI 失敗。
- 必要 extension 或工具載入失敗時，就緒檢查失敗。
- Session 中途修改 Skill 不會造成未經同意的變更。
- 安全拒絕永遠優先於 Skill／Hook 的允許。
- 可量測常駐 Prompt 大小與每個 Skill 載入的 token。

## 相關文件

- [Ch.06 工具](06-tools.md)：工具集合與權限
- [Ch.15 MCP](15-mcp.md)：外部工具來源
- [AGENT.md](../AGENT.md)：Agent 目錄結構與設定
