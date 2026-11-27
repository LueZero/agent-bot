# Fork、對話分支與 Prompt Cache

## 教材對照

[教材第 09 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch09-fork-agents.md) 討論子工作繼承父上下文，並透過穩定的提示前綴降低重複請求成本。這與從任務說明建立獨立 child 是不同設計；成本是否下降取決於實際 Provider 快取與上下文大小。

## Pi SDK 提供什麼

0.79.10 的 `SessionManager` 有分支樹與 `forkFrom()`，`AgentSession.navigateTree()` 可在目前歷史檔切換有效分支；替換整個 Session 的 `fork()` 位於 `AgentSessionRuntime`。這些是歷史管理 API，不會自動替產品建立受管子工作、A2A Task 或快取命中保證。[SDK 使用](00-sdk-usage.md)說明 API 層級。

## 本平台怎麼用

Runner 以 `SessionManager.open()` 保存／恢復自己的 JSONL；Context overflow 失敗回合可回捲有效分支。A2A 委派 child 從明確任務與授權附件開始，同一父 Session 對同一 Agent 的後續委派會沿用該 child 歷史，但不自動複製父對話。`pi-subagents` 的 context 繼承依插件與定義控制，也不等同教材的穩定前綴 fork。

目前沒有對外的 fork endpoint、前台操作、父歷史快照契約或快取共享策略；狀態為**待設計**，不應把 SDK 已有 `fork` 視為平台已完成此能力。

## 後續改善與驗收

- 先定義用途：使用者另開分支，或 Agent 建立受管子工作；兩者的所有權、父子刪除及結果交接分開處理。
- 明確選擇可繼承的訊息、工具結果、附件與角色指示；重驗證同一使用者及儲存綁定，保留現行 delegated 工具限制。
- 若採 `AgentSessionRuntime`，替換後重綁事件與 extension，不能沿用舊 Session 訂閱。
- 量測實際 token、cacheRead、延遲與費用，再決定是否值得繼承大段歷史；不要為快取省略授權限制。
- 驗收父子歷史互不覆寫、跨使用者拒絕、取消／刪除連動及不同 Provider 的快取行為。

相關文件：[子代理人](08-sub-agents.md)、[狀態](03-state.md)、[模型容量](17-performance.md)。
