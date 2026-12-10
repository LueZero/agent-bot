# MCP 外部工具整合

## 教材對照

[教材第 15 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch15-mcp.md) 討論外部工具的發現、傳輸、認證、工具包裝與連線生命週期。可借鏡的是把外部工具接進既有工具執行邊界，而不是另開一條繞過授權的路徑。

## Pi SDK 提供什麼

Pi 內建 MCP extension。CLI 可從 Agent 的 `mcp.json` 及受信任專案的 `.pi/mcp.json` 探索伺服器。僅提供一般工具白名單並不能禁止 MCP 工具註冊；詳見[官方文件](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/docs/mcp.md)。

## 本平台怎麼用

Runner 的 `DefaultResourceLoader` 明確指定 `disabledBuiltinExtensions: ['mcp']`；容器中的子代理人 CLI 也經 `--no-mcp` 啟動。上傳 MCP 配置不會啟用伺服器或新增工具。平台目前只提供白名單內的內建、平台、自訂與 pi-subagents 工具；租戶的 MCP 授權與管理流程**待設計**。

A2A 的 `list_agents` 是代理人 Catalog，`delegate_agent` 交付代理人工作；MCP 則提供外部工具／資源。兩者可以互補，不能把 A2A Card 或一般 HTTP 自訂工具當成已完成的 MCP 支援。

## 後續改善與驗收

- 先做管理員配置的有限 server 清單，明訂選用 transport、端點與服務認證；不自動信任使用者上傳的 MCP 配置。
- 將工具名稱、schema、結果映射為 ToolDefinition，檢查命名衝突，依 Agent 白名單與目前使用者授權啟用。
- 定義連線、呼叫期限、取消、重連、結果大小及錯誤映射；未知執行結果不能自動重做有副作用的呼叫。
- 分開管理每位使用者的憑證與 server 存取範圍；若採 OAuth，另訂回呼、續期及撤銷流程。
- 驗收工具拒絕、失聯／重啟、取消、過大結果與不同使用者憑證不串用，再增加更多 transport。

相關文件：[工具](06-tools.md)、[擴充](12-extensibility.md)、[A2A](../A2A.md)。
