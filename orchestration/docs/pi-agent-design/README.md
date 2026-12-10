# pi Agent 內部設計與教材對照

本系列同時回答三件事：教材提出什麼設計、pi SDK 提供什麼、平台實際怎麼使用及還缺什麼。入門先讀 [SDK 使用與程式入口](00-sdk-usage.md)，平台對話流程見 [ARCHITECTURE.md](../ARCHITECTURE.md)，配置操作見 [AGENT.md](../AGENT.md)，部署見 [DEPLOYMENT.md](../DEPLOYMENT.md)。

## 參考來源與判讀方式

章節主題借鏡 Alejandro Balderas 的 [claude-code-from-source/book](https://github.com/alejandrobalderas/claude-code-from-source/tree/a6d5e452a8e0dd925c22c407c84611b1994562eb/book)。2026-11-27 核對的教材版本為 `a6d5e452a8e0dd925c22c407c84611b1994562eb`。教材描述 Claude Code 的設計，本系列以它作為比較與思考來源，不表示兩套產品的 API、能力或實作相同。

本平台固定使用 `@earendil-works/pi-coding-agent`、`pi-agent-core`、`pi-ai` **1.9.0**（Node.js **≥22.19.0**），搭配獨立插件 `pi-subagents` **0.34.0**。SDK 判讀以已安裝版本的程式、型別與[官方 SDK 文件](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/docs/sdk.md)為準；實際依賴見 [Runner package.json](../../container/runner/package.json)。

| 標示 | 意思 |
|---|---|
| 已實作 | 能指向目前程式或驗證；不表示整章與教材完全相同 |
| 部分實作 | 有主要流程，但教材討論的某些能力或平台驗收仍未完成 |
| 待設計 | 尚無平台契約、流程或對外介面；後續方向是提案，不是現有能力 |
| 採不同方案 | 明確指出目前使用的替代方式，例如 Web UI 代替 Terminal UI |

各章保留「教材對照」「pi 框架提供什麼」「本平台怎麼用」「後續改善與驗收」。尚未設計的主題仍留在索引，避免把缺口誤認為已完成；既有程式不存在的功能不寫成現況。AGENTS.md 的行為指示與作業系統強制隔離分開描述。

## 建議閱讀順序

| 目的 | 順序 |
|---|---|
| SDK 怎麼嵌進 Runner | [00](00-sdk-usage.md) → 01 → 02 → 05 |
| 工作區、AGENTS.md、Skills | [12](12-extensibility.md#agentsmd-與使用者工作目錄) → 06 → [檔案管理](../ARCHITECTURE.md#檔案管理) |
| 子代理人、委派與遠端 | 08 → 09 → 10 → 16 |
| 尚待設計的能力 | 09 → 11 → 14 → 15 → 18 |
| Context 與容量 | 04 → 05 → 17 |

## 十八章對照索引

每篇「教材對照」均附對應原章連結；以下現況只描述平台實作，不把 SDK 有的 API 視為平台已提供的功能。

| 章節 | 教材主題／平台閱讀重點 | 平台現況 |
|---|---|---|
| [01 架構](01-architecture.md) | 迴圈、工具、狀態、權限分工 | 核心已實作；使用者 shell 隔離為已知邊界 |
| [02 啟動](02-bootstrap.md) | 分階段初始化與信任來源 | 已實作服務啟動；效能基準待補 |
| [03 狀態](03-state.md) | 程序、Session、執行與畫面狀態 | 部分實作；非多副本共用 SessionStore |
| [04 模型 API](04-api-layer.md) | Provider、串流、重試、Prompt Cache | 主要流程已實作；快取效益量測待補 |
| [05 Agent Loop](05-agent-loop.md) | 工具迴圈、終止、context 壓縮 | SDK 迴圈與平台防護已實作；不等同教材多層壓縮 |
| [06 工具](06-tools.md) | 工具定義、准入、權限與輸出 | 工具註冊已實作；統一工具授權／輸出預算待設計 |
| [07 並行](07-concurrency.md) | 安全並行、順序、取消 | Session 鎖與委派批次已實作；跨任務同檔寫入待補 |
| [08 子代理人](08-sub-agents.md) | Context、能力、父子生命週期 | 使用 pi-subagents 與平台 A2A，部分實作 |
| [09 Fork](09-fork-agents.md) | 繼承上下文與快取共享 | SDK 有分支／fork；平台 fork child 與快取策略待設計 |
| [10 協作](10-coordination.md) | 任務、交接、背景與團隊協作 | 前景委派及排程已實作；持久 mailbox／swarm 待設計 |
| [11 記憶](11-memory.md) | 跨對話擷取、召回、過期與刪除 | 動態長期記憶待設計 |
| [12 擴充](12-extensibility.md) | Skills、hooks、配置來源 | ResourceLoader／extension 已實作；通用 hooks 與配置信任快照待設計 |
| [13 UI](13-terminal-ui.md) | 增量呈現、更新成本與生命週期 | 採 [Web UI](13-web-interface.md)；長對話效能量測待補 |
| [14 輸入互動](14-input-interaction.md) | 輸入到動作、焦點及狀態 | 訊息與停止已實作；通用工具核准互動待設計 |
| [15 MCP](15-mcp.md) | 外部工具協定與連線管理 | SDK 內建 MCP；Runner 停用，平台授權流程待設計 |
| [16 遠端](16-remote.md) | 遠端生命週期、重連與識別 | 標準 A2A 直聊／委派，受管 Runner 可再提供 Session v1 |
| [17 效能](17-performance.md) | 啟動、token、快取與容量 | Context／usage 已實作；整體效能基準待補 |
| [18 採用與後續](18-epilogue.md) | 取捨、可移植原則與後續驗收 | 記錄已採用方式與待設計項目 |

## 與其他文件的分工

平台流程、Session 刪除、SMB 與日誌以 [ARCHITECTURE.md](../ARCHITECTURE.md) 為入口；A2A 契約見 [A2A.md](../A2A.md)，操作見 [AGENT.md](../AGENT.md)、[SUBAGENT.md](../SUBAGENT.md)、[COMPACTION.md](../COMPACTION.md)。已知信任邊界見 [SECURITY.md](../SECURITY.md)，檔案與刪除流程的驗證範圍及限制見[檔案管理](../ARCHITECTURE.md#檔案管理)。
