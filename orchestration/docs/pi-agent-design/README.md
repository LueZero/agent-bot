# Pi Agent SDK 設計逐章對照

本目錄依 `claude-code-from-source/book` Ch.01–18 逐章檢查這套開源 pi Agent orchestration reference implementation。每章都是可獨立維護的設計文件，不以「不適用」省略；沒有實作的能力會明確標為「未設計」或「產品範圍外」。

核心文件不固定 Agent 名稱、領域或數量。`agents/<id>` 皆為可替換的 deployment profiles；repository 內現有 profiles 只是驗證架構的參考實例，不是框架內建角色。

## 判定定義

| 判定 | 意義 |
|---|---|
| 符合 | 已有等效且可由程式或測試強制的機制 |
| 部分符合 | 有主要流程，但缺少硬邊界、閉環或驗證 |
| 未設計 | 目前沒有對應機制 |
| 不採用 | 經決策不需要採用，必須寫明替代方案與理由 |

Prompt、`AGENTS.md` 或 Skill 中的文字要求只能算行為提示；凡涉及權限、隔離、刪除、外部寫入、實體控制與秘密管理，必須有程式或 OS 層強制才算「符合」。

## 逐章索引

| 章節 | 主題 | 判定 |
|---|---|---|
| [Ch.01 架構](01-architecture.md) | Orchestrator、Runner、AgentSession、工具與權限 | 部分符合 |
| [Ch.02 啟動管線](02-bootstrap.md) | Orchestrator/Runner/Agent 容器啟動 | 部分符合 |
| [Ch.03 狀態](03-state.md) | Session、Task、Insight、Runner 記憶體狀態 | 部分符合 |
| [Ch.04 API Layer](04-api-layer.md) | Model provider、串流、逾時、Prompt Cache | 部分符合 |
| [Ch.05 Agent Loop](05-agent-loop.md) | pi AgentSession、恢復、壓縮、終止 | 部分符合（核心較完整） |
| [Ch.06 Tools](06-tools.md) | 工具註冊、權限、結果預算、檔案邊界 | 重大缺陷 |
| [Ch.07 並行](07-concurrency.md) | Session lock、工具並行、順序與中斷 | 部分符合 |
| [Ch.08 Subagents](08-sub-agents.md) | pi-subagents 與跨 Agent 委派 | 部分符合 |
| [Ch.09 Fork Agents](09-fork-agents.md) | 父 Context 繼承與 Prompt Cache | 未設計 |
| [Ch.10 協調](10-coordination.md) | A2A、Task Scheduler、Coordinator | 部分符合 |
| [Ch.11 Memory](11-memory.md) | 跨 Session 記憶與治理 | 未設計 |
| [Ch.12 擴充](12-extensibility.md) | Skills、Custom Tools、Hooks | 部分符合 |
| [Ch.13 UI](13-terminal-ui.md) | 串流呈現與 UI 狀態 | orchestration 內未設計 |
| [Ch.14 Input](14-input-interaction.md) | 輸入解析、動作與互動狀態 | orchestration 內未設計 |
| [Ch.15 MCP](15-mcp.md) | 標準工具協定與連線管理 | 未設計 |
| [Ch.16 Remote](16-remote.md) | A2A/SSE/WebSocket 與遠端信任 | 部分符合，安全未閉環 |
| [Ch.17 Performance](17-performance.md) | Context、Cache、Startup、量測 | 部分符合 |
| [Ch.18 總結](18-epilogue.md) | 採用決策、完成定義與路線 | 有條件採用 |

## 既有文件整併

| 舊文件 | 新的主要落點 | 舊文件後續角色 |
|---|---|---|
| `AGENT.md` | Ch.01、02、06、08、12 | Agent 配置入口 |
| `COMPACTION.md` | Ch.05、17 | 壓縮配置入口 |
| `SECURITY.md` | Ch.06、07、16 | 安全入口與 P0 摘要 |
| `SUBAGENT.md` | Ch.08、09、10 | Subagent 配置入口 |
| `LEADERBOARD.md` | 不納入 Agent 章節 | 獨立的使用者展示／產品功能規格 |
| `ARCHITECTURE.md` | 平台總覽 | Web／Orchestrator／Agent Container 關係及容器服務拓樸；不重複 Agent 內部設計 |

## 共用生產完成條件

- 所有安全規則都有程式或 OS 層 enforcement。
- Agent manifest、Skill 引用工具、SDK 版本與文件由 CI 驗證。
- 每個 Session、工具、背景工作、A2A 呼叫、Context 與輸出皆有硬上限。
- 多使用者、Path Traversal、核准、競態與遠端身分皆有 integration tests。
- Ch.13–15 若決定不採用，要留下正式 ADR，而不是保持模糊。
