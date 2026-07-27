# Ch.15 — MCP 工具協定

教學來源：[ch15-mcp.md](../claude-code-from-source/book/ch15-mcp.md)

## 本章判定

**未設計。** 目前 Agent tools 是 pi built-ins、JS ToolDefinition 與 bash scripts，沒有 MCP server config、transport、OAuth、connection state 或 tool wrapping。

MCP 不是每個系統都必須使用；但若未來要連接更多標準工具，應先做正式採用／不採用決策。

## 教學原則

- 先從 stdio transport 起步，再依需要加入 HTTP/SSE/OAuth。
- 設定有 scope、priority 與 trust boundary。
- 工具名稱正規化為有限字元／長度並加 server prefix。
- Tool annotations 影響 read-only/concurrency，但仍須本地 policy。
- OAuth lazy 啟動，401 後才進 discovery。
- Connection 有 disconnected/connecting/connected/failed/expired 狀態。
- connect、list、call 各有分層 timeout。
- 輸出需處理惡意 Unicode、大小與錯誤 body。

## 現有可替代但不等價的能力

- Custom Tool Loader 可載入本地 JS tools。
- A2A 是 Agent-to-Agent transport，不是 MCP。
- Skills 中用 curl/bash 連外，不提供標準工具 discovery 或 capability negotiation。
- pi vendored source可能具有 MCP 能力，但 Runner 未配置或暴露；不能算已實作。

## 未設計項目

- `mcpServers` manifest/schema 與設定 scope。
- stdio/HTTP transport 生命週期。
- tool name prefix/collision/description cap。
- server allowlist、command/path/env policy。
- OAuth discovery、token storage、refresh、expiry。
- MCP connection registry、batch connect、reconnect/backoff。
- readOnly/destructive annotation 對 PolicyEngine 的映射。
- output Unicode sanitation、byte budget、structured error。
- DNS rebinding/SSRF 防護。
- per-server audit、health、quota。

## 採用建議

第一階段只允許部署者管理的 stdio server：

- manifest 使用 exact executable 與 args allowlist；
- 不允許 Agent／使用者任意提供 command；
- server process 使用非 root、固定 cwd、最小 env、CPU/memory/time limits；
- MCP tool 先經本地 Tool Policy wrapper，再進 pi；
- 工具名稱使用 `mcp__<server>__<tool>`。

HTTP/OAuth transport 等 stdio 安全模型及測試成熟後再加入。

## 驗收（若採用）

- 不可信 config 無法啟動任意 process 或連任意內網位址。
- tool collision、過長 description、惡意 Unicode 被正規化。
- connect/list/call timeout 可獨立觀察。
- 連線過期可復原且不會重複副作用。
- MCP annotation 不可繞過本地 approval policy。

