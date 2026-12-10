# 教材 UI 設計與平台 Web 呈現

## 教材對照

[教材第 13 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch13-terminal-ui.md) 以 Terminal UI 討論增量更新、呈現成本及長時間執行的資源管理。本平台借鏡這些原則，呈現介面採 Web，不複製教材的終端渲染器。

## Pi SDK 提供什麼

SDK 的 AgentSession 事件可供宿主建立自己的 UI；Pi 套件另含互動 CLI，但平台 Runner 嵌入的是 SDK。Web 使用者不會直接操作 SDK 的 Terminal UI。

## 本平台怎麼用

Runner 將 SDK 事件轉為 HTTP SSE，`web` 處理文字增量、工具、委派、壓縮、重試與完成。受管 Session v1 direct 另以持久事件、序號與 `Last-Event-ID` 續接；標準 Card 不承諾遠端重播，本機 Prompt SSE 斷線仍採取消語義。完整事件與前台位置保留在 [13-web-interface.md](13-web-interface.md)。

這一章屬**採不同方案，呈現原則部分實作**。有增量事件不代表已量測或解決長對話的重繪成本。

## 後續改善與驗收

- 量測長對話、工具大量輸出及多個委派同時更新時的重繪、記憶體與事件佇列。
- 再依量測決定增量批次更新、Markdown 處理與清單虛擬化；這些尚未視為完成。
- 驗收斷線重播不重複、終態不遺漏、切換對話後解除訂閱，以及長時間使用不持續累積事件。

相關文件：[Web 串流](13-web-interface.md)、[輸入互動](14-input-interaction.md)、[效能](17-performance.md)。
