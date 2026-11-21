# Ch.01 — Agent 架構

這篇說明一個使用者訊息從 Orchestrator 走到 pi `AgentSession`、再到工具的整條路徑，以及權限邊界目前做到哪裡。適合第一次看這個專案、想先建立整體圖像的人。

對照教材：*claude-code-from-source* Ch.01 Architecture。

## 本篇重點

- **判定：部分符合。** Orchestrator → Runner → pi `AgentSession` → 工具的主流程完整，支援多種模型 Provider 與跨 Agent 委派。
- **最大缺口：權限。** 沒有集中的權限模式與逐次核准；內建 `bash`／`write`／`edit` 可繞過自訂工具的路徑限制。
- 使用者可以直接和任何已登錄的 Agent 對話；協調者 `main` 只是範例部署中的入口，不是框架內建角色。

## 設計原則（教材）

- Agent 核心由六個抽象組成：迴圈、訊息、工具、權限、狀態、模型 Provider。
- 工具要自我描述能力與安全性。
- 權限集中成少數幾種模式，不散落在各處檢查。
- 子代理人重用同一個迴圈；需要提升權限時往父層回報（bubble），不能自行提升。
- 基礎狀態與 UI 狀態依存取模式分層。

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
      │  本機：直連 Runner；跨主機：經對方 Orchestrator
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
| 容器拓樸 | [ARCHITECTURE.md](../ARCHITECTURE.md) |

已做到的事：

- 每個 Agent 有獨立容器與設定；核心可以支援 0..N 個 worker。
- `agent.json` 可選 `provider`、`model`、`baseUrl`，同時支援地端與雲端模型。
- 使用者可直接對話任何 Agent（direct Session）。`agent.json` 設 `delegation.enabled: true` 的 Agent，在 direct Session 中會拿到 `list_agents`、`delegate_agent`、`delegate_parallel`。
- 被委派的 Session 一律是 delegated：沒有上述三個工具，只能用本容器的前景 `subagent`（見 [Ch.08](08-sub-agents.md)）。
- 每位使用者的工作目錄是 `/workspace/<userId>/agent-config`，同時當作 pi 的 cwd 與 agentDir；每輪 system prompt 都會寫明完整路徑與相對路徑基準。這是給模型的提示，不是檔案系統隔離。

## 限制與待補

- **P0：** 沒有權限模式、規則解析與逐次核准。
- **P0：** 內建 `bash`／`read`／`write`／`edit` 可用絕對路徑，讓自訂工具的路徑限制失效。
- **P0：** 每位使用者工作目錄中的 Agent 來源（`AGENTS.md`、skills 等）是指向同一個可寫 `/agent-config` 的符號連結；任何使用者經由它修改，會影響同一 Agent 的所有使用者。
- 範例協調者 `main` 文字上只負責協調，實際仍有寫檔與 shell 能力，角色邊界不一致。
- Orchestrator、Runner、pi SDK、Agent 文件之間沒有 schema 與契約測試確保一致。

## 建議方向與驗收

建議：

1. 建立集中的 `PolicyEngine.decide(使用者, Agent, Session, 工具, 參數)`。
2. 工具依風險分級：唯讀、工作區寫入、外部變更、破壞性、實體控制。
3. 協調型 Agent 只拿協調工具，worker 才有受限的操作能力。
4. 使用者層級的檔案、秘密、網路邊界由容器或 broker 強制。
5. 每個 `AgentSession` 保存不可變的設定與政策快照。

驗收：

- 新工具沒有宣告風險等級時拒絕啟動。
- 同一請求在 Orchestrator、Runner、工具三層看到的使用者／Session／Agent 身分一致。
- 協調型 Agent 無法直接執行 worker 的操作。
- 使用者 A 無法存取使用者 B 的工作區、Session 或秘密。

## 相關文件

- [Ch.06 工具](06-tools.md)：權限與工具缺口細節
- [Ch.08 子代理人](08-sub-agents.md)：委派與 subagent
- [AGENT.md](../AGENT.md)：建立與設定 Agent
- [ARCHITECTURE.md](../ARCHITECTURE.md)：平台與容器拓樸
