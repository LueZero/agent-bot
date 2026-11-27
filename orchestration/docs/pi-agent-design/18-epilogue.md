# 採用方式與後續改善

## 教材對照

[教材第 18 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch18-epilogue.md) 回顧迴圈、工具、記憶、fork 與 hooks 的取捨，也區分可移植原則與特定產品規模下的實作。本平台採用相同的檢查角度，不以複製所有功能作為目標。

## 目前採用方式

| 主題 | 平台選擇 | 實作位置／說明 |
|---|---|---|
| Agent 迴圈 | 使用 Pi AgentSession，外加 Run 政策與事件轉換 | [00](00-sdk-usage.md)、[05](05-agent-loop.md) |
| 對話狀態 | SDK JSONL 加平台 Session／Run／A2A 索引 | [03](03-state.md) |
| 工具與知識 | SDK 內建工具、平台工具、自訂工具、受信任 AGENTS.md／Skills | [06](06-tools.md)、[12](12-extensibility.md) |
| 多 Agent | 本容器 pi-subagents；跨 Agent 用 A2A，前景交接 | [08](08-sub-agents.md)、[10](10-coordination.md)、[16](16-remote.md) |
| 使用者檔案 | 同一 SMB，依已驗證使用者選目錄；執行資料留在各節點 | [檔案管理](../ARCHITECTURE.md#檔案管理) |
| 介面 | HTTP／SSE 與 Web，不採教材的 Terminal UI 實作 | [13](13-terminal-ui.md) |

## 待設計與驗收範圍

以下是後續改善方向，不代表已承諾版本、已有 API 或驗收通過。

| 主題 | 待補設計 | 完成時應能驗證 |
|---|---|---|
| 使用者執行隔離 | 每位使用者的檔案可見範圍與服務權限；現況仍掛整份 SMB | shell 與程式也不能跨使用者目錄，見 [SECURITY](../SECURITY.md#部署邊界) |
| Fork 與快取 | 上下文繼承、所有權、生命週期及 Provider 實際效益 | 歷史不互改、刪除連動、token／cache 指標可比較，見 [09](09-fork-agents.md) |
| 長期記憶 | 擷取、召回、修正與衍生資料刪除 | 不串使用者、刪後不回寫，見 [11](11-memory.md) |
| 工具核准與 hooks | 可由程式強制的核准、期限及配置信任快照 | 未核准不執行、取消後不補做，見 [12](12-extensibility.md)、[14](14-input-interaction.md) |
| 外部工具 | MCP server 配置、認證與生命週期 | 呼叫邊界與憑證隔離，見 [15](15-mcp.md) |
| 遠端發現與部署 | 受信任來源、候選 Card 與更新；異質實機 SMB／A2A 驗收 | 失聯、身份變更、掛載恢復可確認，見 [16](16-remote.md) |
| 效能與持續一致性 | 長對話／並行／啟動基準，SDK 升級及文件核對 | 指標可重跑，範例及契約與固定版本相符，見 [17](17-performance.md) |

每項完成應同時更新程式入口、驗證證據與對應章節。檔案與刪除流程的驗證範圍見[檔案管理](../ARCHITECTURE.md#檔案管理)，已知執行邊界見 [SECURITY.md](../SECURITY.md#部署邊界)；教材對照不是完整產品驗收，也不能替代實機測試。
