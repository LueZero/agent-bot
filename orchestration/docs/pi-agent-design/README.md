# pi Agent 設計筆記

這個資料夾整理「pi agent 框架提供了什麼」以及「本平台如何使用它、還缺什麼」。適合第一次接觸專案、想了解 Agent 內部怎麼運作的開發者與維運人員；部署與 `agent.json` 操作請先看 [AGENT.md](../AGENT.md)。

## 這個系列是什麼

- 本平台以 pi 套件（`@earendil-works/pi-coding-agent` 0.79.10）與 `pi-subagents` 0.34.0 為核心，外面包一層 Orchestrator 與 Runner。
- 每一篇對照開源教材 *claude-code-from-source* 的同名章節（Ch.01～18，教材本身不隨本 repo 提供），檢查本平台做到哪裡。
- 沒有實作的能力會明寫「未設計」，不會用「不適用」帶過。
- 文件不綁定特定 Agent 名稱或數量；`agents/<id>/` 底下的設定都是可替換的範例。

## 先認識幾個名詞

| 名詞 | 意思 |
|---|---|
| Orchestrator | 平台控制層：登入、Session、檔案、委派路由、排程。程式在 `src/` |
| Runner | 每個 Agent 一個容器，裡面跑 pi `AgentSession`。程式在 `container/runner/src/` |
| 協調者 `main` | 範例部署中的通用入口 Agent，負責把工作分派給其他 Agent |
| worker | 執行專業工作的 Agent，例如本機 `worker-a`、遠端主機上的 `worker-b` |
| direct Session | 使用者直接對話的 Session，可以委派給其他 Agent |
| delegated Session | 被委派而建立的子 Session，不能再委派出去 |
| Run | 一次 prompt 或一次委派的執行，有自己的 `runId` 與 deadline |
| subagent | 在同一個 Runner 容器內啟動的子程序（`pi-subagents`），不是跨容器委派 |

## 每篇的固定結構

1. **本篇重點**：結論與判定，先看這段就知道現況。
2. **設計原則**：教材建議的做法。
3. **pi 框架提供什麼**：SDK 本身已有的能力。
4. **本平台怎麼用**：平台在 pi 之外加了什麼、程式在哪裡。
5. **限制與待補**：已知缺口，P0 表示上線前必須處理。
6. **建議方向與驗收**：之後補強時的目標與檢查方式。
7. **相關文件**。

## 判定標準

| 判定 | 意思 |
|---|---|
| 符合 | 已有等效機制，並由程式或測試強制 |
| 部分符合 | 主要流程已有，但缺少硬邊界、閉環或驗證 |
| 未設計 | 目前沒有對應機制 |
| 不採用 | 經決策不需要，必須寫出替代方案與理由 |

寫在 Prompt、`AGENTS.md` 或 Skill 裡的要求只算「行為提示」。凡是權限、隔離、刪除、外部寫入、實體控制與秘密管理，必須有程式或作業系統層的強制才能算「符合」。

## 建議閱讀順序

| 你想了解 | 建議順序 |
|---|---|
| 整體怎麼運作（新手） | 01 → 05 → 08 → 10 → 16 |
| 並行、逾時與取消 | 07 → 04 → 17 |
| 安全與權限缺口 | 06 → 16 → 01 |
| 擴充 Agent（Skills、工具） | 12 → 06 → 08 |
| 尚未設計的能力 | 09、11、13、14、15 |
| 整體採用決策 | 18 |

## 章節索引

| 章節 | 主題 | 判定 |
|---|---|---|
| [01 架構](01-architecture.md) | Orchestrator、Runner、AgentSession、工具與權限 | 部分符合 |
| [02 啟動流程](02-bootstrap.md) | Orchestrator／Runner／Agent 容器如何啟動 | 部分符合 |
| [03 狀態](03-state.md) | Session、Run、排程、Runner 記憶體狀態 | 部分符合 |
| [04 模型 API](04-api-layer.md) | Provider、串流、逾時、重試、Prompt Cache | 部分符合 |
| [05 Agent Loop](05-agent-loop.md) | 執行迴圈、終止、壓縮與回捲 | 部分符合（核心較完整） |
| [06 工具](06-tools.md) | 工具註冊、權限、結果上限、檔案邊界 | 重大缺陷 |
| [07 並行](07-concurrency.md) | Session 鎖、委派並行、逾時與取消 | 部分符合 |
| [08 子代理人](08-sub-agents.md) | 本機 subagent 與跨 Agent 委派 | 部分符合 |
| [09 Fork](09-fork-agents.md) | 繼承父對話與 Prompt Cache | 未設計 |
| [10 協作](10-coordination.md) | 委派流程、排程、多 Agent 協作 | 部分符合 |
| [11 記憶](11-memory.md) | 跨 Session 記憶 | 未設計 |
| [12 擴充](12-extensibility.md) | Skills、自訂工具、Hooks | 部分符合 |
| [13 串流 UI](13-terminal-ui.md) | 串流事件與前端呈現 | 部分符合（前端在另一個 repo） |
| [14 輸入與互動](14-input-interaction.md) | 輸入驗證、使用者動作、核准流程 | 部分符合（核准流程未設計） |
| [15 MCP](15-mcp.md) | 標準工具協定 | 未設計 |
| [16 遠端與跨主機](16-remote.md) | 跨主機委派、SSE、遠端信任 | 部分符合，安全未閉環 |
| [17 效能與容量](17-performance.md) | Context、模型容量、量測 | 部分符合 |
| [18 總結](18-epilogue.md) | 採用決策與完成定義 | 有條件採用 |

## 和其他文件的關係

| 文件 | 內容 | 與本系列的分工 |
|---|---|---|
| [AGENT.md](../AGENT.md) | 建立 Agent、`agent.json`、AGENTS.md、Skills、工具 | 操作手冊；設計與缺口看 01、02、06、12、17 |
| [COMPACTION.md](../COMPACTION.md) | 壓縮、有效 context、多對話並行容量 | 設計與缺口看 05、17 |
| [SUBAGENT.md](../SUBAGENT.md) | `pi-subagents` 用法與 `models.json` | 操作手冊；設計看 08、09、10 |
| [SECURITY.md](../SECURITY.md) | 現行安全政策 | 政策入口；實作缺口看 06、07、16 |
| [ARCHITECTURE.md](../ARCHITECTURE.md) | Web／Orchestrator／Runner 與 Compose 拓樸 | 平台總覽；不重複 Agent 內部設計 |
| [需求 00001 設計規格](../requirements/00001/DESIGN-SPEC.md) | 執行政策、Run、取消與恢復 | 逾時與停止契約的正式規格 |

## 共用的上線完成條件

- 所有安全規則都有程式或作業系統層的強制。
- Agent 設定、Skill 引用的工具、SDK 版本與文件由 CI 驗證一致。
- 每個 Session、工具、背景工作、委派、Context 與輸出都有硬上限。
- 多使用者隔離、路徑穿越、核准、競態與遠端身分都有整合測試。
- 13～15 章若決定不採用，要留下正式的決策紀錄（ADR），而不是保持模糊。
