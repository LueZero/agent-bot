# Agent 架構

這篇說明一個使用者訊息從 Orchestrator 走到 pi `AgentSession`、再到工具的整條路徑，以及權限邊界目前做到哪裡。適合第一次看這個專案、想先建立整體圖像的人。

## 本篇重點

- Orchestrator → Runner → pi `AgentSession` → 工具的主流程完整，支援多種模型 Provider 與跨 Agent 委派。
- 使用者可選擇中央目錄中的本機 Runner、遠端 Runner 或相容的獨立 A2A 服務直接對話；三者也都能成為委派目標。受管 Session v1 是額外能力，不是標準直聊的必要條件。

## 教材對照

[教材第 01 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch01-architecture.md)：教材以迴圈、工具、狀態與權限等抽象解釋 Agent。本平台以 Pi AgentSession 承接迴圈，另外由 Runner／Orchestrator 管理服務、使用者與 A2A；比較的是責任與保證，不是要求同一個函式或目錄結構。

## pi 框架提供什麼

- `AgentSession`：模型迴圈、工具呼叫、事件串流、壓縮。
- `JsonlSessionManager`：以 JSONL 保存每個 Session 的對話。
- `ToolDefinition`：工具名稱、描述、參數 schema、`execute`。
- 內建工具：`bash`、`read`、`write`、`edit`、`grep`、`find`、`ls`。
- ResourceLoader：載入 `AGENTS.md`、Skills、Prompt 模板與 extensions。
- `pi-subagents`：在同一容器內啟動子程序型子代理人。

## 本平台怎麼用

```text
Web／API 用戶端
      │  HTTP、SSE、WebSocket
      ▼
Orchestrator（src/）
  ├─ 登入、Session、檔案、排程、對話洞察
  └─ 委派路由、Agent 登錄表
      │  本機直聊：Prompt SSE；遠端直聊／所有委派：依 Card 走 A2A
      ▼
Runner（container/runner/src/，每個 Agent 一個容器）
  ├─ agent.json、AGENTS.md、skills/、prompts/
  ├─ pi AgentSession ＋ JsonlSessionManager
  ├─ 內建工具 ＋ 平台工具 ＋ 自訂工具
  └─ 迴圈防護、進度、最終回覆、壓縮等 extensions
```

| 項目 | 位置 |
|---|---|
| Orchestrator 組裝 | [`src/index.ts`](../../src/index.ts) |
| Runner 組裝 | [`container/runner/src/index.ts`](../../container/runner/src/index.ts) |
| Session 建立 | [`container/runner/src/session-manager.ts`](../../container/runner/src/session-manager.ts) |
| Agent 設定 | `agents/<id>/agent.json` |
| 行為與領域知識 | `agents/<id>/AGENTS.md`、`agents/<id>/skills/` |
| 對話與委派路徑 | [ARCHITECTURE.md](../ARCHITECTURE.md) 與 [A2A.md](../A2A.md) |
| 容器拓樸 | [DEPLOYMENT.md](../DEPLOYMENT.md) |

已做到的事：

- 每個受管 Agent 有獨立容器與設定；獨立 A2A 服務自行選擇執行環境。
- `agent.json` 可選 `provider`、`model`、`baseUrl`，同時支援地端與雲端模型。
- `agent.json` 設 `delegation.enabled: true` 的 Runner，在 direct Session 中載入 `list_agents`、`delegate_agent`；`maxParallel ≥ 2` 時另載入 `delegate_parallel`。實際使用須通過中央 alias 政策並持有有效的父 Run capability；遠端 Runner 的 `ORCHESTRATOR_URL` 指回同一中央入口。
- 平台受控委派的 Session 為 delegated：沒有上述三個工具，只能用本容器的前景 `subagent`（見 [子代理人與委派](08-sub-agents.md)）。
- 目前 cwd 為 `/agent-data/<userId>`，所有 Agent／Session 共用已驗證使用者檔案樹。AGENTS.md／Skills／工具從 `/agent-config` 載入，程式依 Dockerfile 放置；使用者交付物直接寫入共用根目錄，再以 `link_file` 取得入口下載連結。平台不建立固定分類目錄，詳見[檔案管理](../ARCHITECTURE.md#檔案管理)。

## 後續改善與驗收

- 以 SDK 版本與程式入口維護責任表；後續擴充應說明由 SDK、插件或平台哪一層處理。
- 使用者執行隔離仍是已知邊界；後續另設計每位使用者的檔案可見範圍，驗收以實際工具操作為準。

## 相關文件

- [工具](06-tools.md)：工具集合與路徑邊界
- [子代理人](08-sub-agents.md)：委派與 subagent
- [AGENT.md](../AGENT.md)：建立與設定 Agent
- [ARCHITECTURE.md](../ARCHITECTURE.md)：平台與容器拓樸
