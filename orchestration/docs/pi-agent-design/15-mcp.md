# MCP 外部工具整合

## 教材對照

[教材第 15 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch15-mcp.md) 討論外部工具的發現、傳輸、認證、工具包裝與連線生命週期。可借鏡的是把外部工具接進既有工具執行邊界，而不是另開一條繞過授權的路徑。

## Pi SDK 提供什麼

目前使用的 Pi 0.79.10 沒有內建 MCP client；可透過 extension／custom tool 加入。`ToolDefinition` 與 `customTools` 是平台可能使用的轉接點，但並未自動處理 MCP 的連線、認證或重連。[SDK 使用](00-sdk-usage.md)說明工具註冊位置。

## 本平台怎麼用

目前工具來自 Pi 內建、平台工具、可信任來源的 `tools/` 與 pi-subagents。平台尚無 MCP server 設定格式、client／transport 管理、`tools/list` 同步或 MCP 認證流程；此能力**待設計**。

A2A 的 `list_agents` 是代理人 Catalog，`delegate_agent` 交付代理人工作；MCP 則提供外部工具／資源。兩者可以互補，不能把 A2A Card 或一般 HTTP 自訂工具當成已完成的 MCP 支援。

## 後續改善與驗收

- 先做管理員配置的有限 server 清單，明訂選用 transport、端點與服務認證；不自動信任使用者上傳的 MCP 配置。
- 將工具名稱、schema、結果映射為 ToolDefinition，檢查命名衝突，依 Agent 白名單與目前使用者授權啟用。
- 定義連線、呼叫期限、取消、重連、結果大小及錯誤映射；未知執行結果不能自動重做有副作用的呼叫。
- 分開管理每位使用者的憑證與 server 存取範圍；若採 OAuth，另訂回呼、續期及撤銷流程。
- 驗收工具拒絕、失聯／重啟、取消、過大結果與不同使用者憑證不串用，再增加更多 transport。

相關文件：[工具](06-tools.md)、[擴充](12-extensibility.md)、[A2A](../A2A.md)。
