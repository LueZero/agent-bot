# 資源載入與擴充

這篇說明怎麼替 Agent 增加知識與能力：`AGENTS.md`、Skills、自訂工具、子代理人定義與 pi extension。適合要新增或修改 Agent 設定的人。

## 本篇重點

- 每個 Agent 的 `AGENTS.md`、`skills/`、`tools/`、`agents/` 可由 ResourceLoader、Runner 或 pi-subagents 載入；通用 hooks 管理並未完成。

## 教材對照

[教材第 12 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch12-extensibility.md) 分開處理 Skills 的知識內容與 hooks 的執行控制，並討論配置的信任時機。本平台使用 Pi 的 ResourceLoader 與 extension 事件作為組裝點；目前的內建防護不能直接視為教材完整的 hooks 系統。

## pi 框架提供什麼

- ResourceLoader：載入 `AGENTS.md`、Skills、Prompt 範本與 extension。
- Skills 依描述觸發，按需載入全文。
- Extension 事件可介入模型請求、工具呼叫與 Session 生命週期。
- `pi-subagents` 的子代理人定義檔。

## 本平台怎麼用

| 類型 | 位置 | 說明 |
|---|---|---|
| Agent 指示 | `agents/<id>/AGENTS.md` | 角色、行為規則與路由指引；本身不是權限隔離 |
| Skills | `agents/<id>/skills/*/SKILL.md` | 領域知識與操作步驟 |
| Prompt 範本 | `agents/<id>/prompts/*.md` | 提供可依名稱展開的輸入範本 |
| 子代理人定義 | `agents/<id>/agents/*.md` | 定義該 Runner 可啟動的本機子代理人 |
| 自訂工具 | `agents/<id>/tools/*.js`、`*.mjs` | 建立 Session 時動態載入 |
| 平台 extension | Runner 內建 | 執行政策（迴圈防護、回合上限）、進度、`pi-subagents` 包裝 |
| 資源包裝 | `OperationalResourceLoader`、`SecureResourceLoader` | 把安全與操作提示附加到 system prompt |

- 新 Session 讀取 agent.json 與配置資源；既有自訂工具模組的更新須考慮 Node import cache，操作方式見 [設定手冊](../AGENT.md#custom-tools--自訂工具)。
- 路由指引可寫在 `AGENTS.md`；可委派的目標由 `list_agents` 依登錄與授權查詢。
- 目前 cwd 為 `/agent-data/<userId>`，所有 Agent／Session 共用已驗證使用者檔案樹。AGENTS.md／Skills／工具從 `/agent-config` 載入，程式依 Dockerfile 放置；使用者交付物直接寫入共用根目錄，再以 `link_file` 取得入口下載連結。平台不建立固定分類目錄，詳見[檔案管理](../ARCHITECTURE.md#檔案管理)。

## AGENTS.md 與使用者工作目錄

**會載入，不依賴在每個使用者工作區放一份 AGENTS.md。** `createSession()` 明確將「檔案 cwd」與「角色配置來源」分開。

```mermaid
flowchart LR
    A["Agent 配置來源<br/>/agent-config/AGENTS.md"] -->|建立 Session 時讀取| L["DefaultResourceLoader<br/>agentsFilesOverride"]
    K["/agent-config/skills"] -->|additionalSkillPaths| L
    L --> P["AgentSession system prompt<br/>角色＋Skill 清單＋平台提示"]
    U[("/agent-data/使用者<br/>本輪上傳與產出")] <-->|cwd、檔案工具| S["同一個 AgentSession"]
    P --> S
```

| 問題 | SDK 預設與本平台的實際處理 |
|---|---|
| SDK 預設從哪裡找指示？ | DefaultResourceLoader 會讀 agentDir，並沿 cwd 的祖先目錄尋找 context 檔案 |
| 平台是否使用這個預設搜尋？ | 設 `noContextFiles: true`，再用 `agentsFilesOverride` 只注入可信任來源的 AGENTS.md |
| Skills 跟著使用者 cwd 變嗎？ | 設 `noSkills: true` 關閉一般搜尋，以 `additionalSkillPaths` 明確指定來源 `skills/`；metadata 進 prompt，全文按需讀取 |
| 使用者上傳 AGENTS.md／.pi/SYSTEM.md 呢？ | 不自動當角色或系統配置載入；Runner 另明確設定 SYSTEM.md 與 APPEND_SYSTEM.md 的來源 |
| `.pi/mcp.json` 能啟動工具嗎？ | 不能；Runner 停用 `builtin:mcp`，容器預設子程序也以 `--no-mcp` 啟動，見 [15](15-mcp.md) |
| 兩個 Agent 使用同一使用者目錄會混用角色嗎？ | 各 Runner 的配置來源與每個 AgentSession 的 ResourceLoader 各自組裝；cwd 共用不代表角色檔共用 |
| 修改後何時生效？ | 新建／重新建立 AgentSession 時讀取；已有記憶體 Session 沒有每輪自動重讀機制。新對話或 Runner 重啟後重新建立 Session 才能確認新內容 |
| 沒有來源 AGENTS.md 呢？ | 不注入該角色檔；SDK 基底與平台提示仍存在，不會改去採信使用者上傳的同名檔案 |

實際參數位於 [session-manager.ts](../../container/runner/src/session-manager.ts)：`cwd: workspaceDir`、`agentDir`、`noContextFiles`、`agentsFilesOverride` 與 `additionalSkillPaths`。SDK 透過 `getAgentsFiles()` 把內容組進 system prompt；`SecureResourceLoader` 與 `OperationalResourceLoader` 保留這個來源，再附加平台提示。

此處指 Runner 建立的 direct／delegated AgentSession。同容器 subagent 的額外 context 繼承由插件及定義控制，見 [08](08-sub-agents.md)，不能直接推定為複製父 Session 的全部 prompt。

驗證使用 [resource-loading.test.mjs](../../container/runner/test/resource-loading.test.mjs) 與其真實 SDK probe：在使用者目錄放入不同的 AGENTS.md、SYSTEM.md、Skill 及 MCP 配置，確認來源與工具不越界。測試也經本機模擬模型執行實際 TypeBox 工具、續接舊版 JSONL，並啟動獨立的子代理人 CLI；不需真實帳戶。

## 後續改善與驗收

- 通用使用者 hooks 的設定格式、事件、阻擋回應與期限仍待設計；目前是平台內建 extension。
- 若要支援運行中配置重載，先定義信任快照、版本與 Session 切換時機，避免修改配置後無聲改變執行中的權限。
- 驗收新舊 Session 的配置版本、擴充載入失敗及上傳目錄不被當程式配置；不把 AGENTS.md 的文字規範當成工具核准或 shell 隔離。

## 相關文件

- [工具](06-tools.md)：工具集合與權限
- [AGENT.md](../AGENT.md)：Agent 目錄結構與設定
