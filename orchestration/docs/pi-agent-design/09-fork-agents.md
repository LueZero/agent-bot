# Ch.09 — Fork 與 Prompt Cache

這篇說明「讓子代理人繼承父對話完整內容」（fork）這種做法，以及本平台目前為什麼沒有採用。適合在評估是否要讓子工作共用父對話、或想利用模型前綴快取的人。

對照教材：*claude-code-from-source* Ch.09 Fork Agents。

## 本篇重點

- **判定：未設計。**
- 跨 Agent 委派一律送「全新的結構化任務說明」，不帶父對話；本機 subagent 依定義檔決定 context，範例設定為全新（`fresh`）。
- 沒有父子前綴逐位元組相同的保證、沒有 fork 防遞迴規則，也沒有快取成本量測。
- 建議先量測再決定；若收益不明，正式記錄為「不採用」。

## 設計原則（教材）

- Fork 子代理人繼承父層的 system prompt、工具、訊息與 context，重用逐位元組相同的快取前綴。
- 只能在繼承的前綴之後附加內容，不能改動前綴。
- 明確禁止遞迴 fork。
- Fork 可從同步轉為背景，但需要獨立的生命週期。
- Context 差異大、權限不同、或不需要父歷史時，不應 fork。
- 是否 fork 依 token 與快取成本決定，而不是圖方便。

## pi 框架提供什麼

- `pi-subagents` 子代理人定義可設 `defaultContext`（例如 `fresh`）與 `inheritProjectContext`。
- `inheritProjectContext: true` 只繼承專案層 context（例如 `AGENTS.md`），不等於完整的父對話前綴。

## 本平台怎麼用

- 範例 `plan` 子代理人設 `defaultContext: fresh`。
- 跨 Agent 委派由 `delegate_agent` 組出新的任務說明與交接規則，不保留父層的 API 請求前綴。這是刻意的「非 fork」模式：只傳必要資訊，避免洩漏無關的父 context。
- 子代理人子程序以 `/agent-config/models.json` 解析模型；沒有提供時，Runner 依 `agent.json` 與父 Session 的有效 context 上限自動產生（見 [SUBAGENT.md](../SUBAGENT.md)）。範例協調者 `main` 自帶的 `models.json` 宣告 24576／4096，比父 Session 保守。

## 限制與待補

- 沒有 fork context 快照與父子訊息身分。
- 沒有穩定 prompt 前綴逐位元組相同的測試。
- 沒有平台層的遞迴 fork 防護規則。
- 沒有子代理人的 cacheRead／cacheWrite 成本追蹤。
- 沒有「同步轉背景」與父層取消關係的明確契約。
- 沒有「何時用 fresh、inherit、fork」的路由政策。

## 建議方向與驗收

目前地端模型的快取能力與成本都沒有量測，因此不應直接照搬 fork。先量測：

1. 模型伺服器是否支援前綴快取；
2. 父 context 平均大小，以及子工作實際需要的比例；
3. 快取命中對延遲與 GPU KV cache 的實際收益；
4. fork 對資料最小化與權限隔離的負面影響。

若收益不明，可用正式決策記錄：「跨 Agent 委派一律使用全新的結構化交接；本機 subagent 只在明確需要時繼承」，並把 fork 標為不採用。

若決定採用，驗收：

- Fork 前後的穩定前綴逐位元組相同。
- 子代理人不可再 fork，除非設定明確允許且有深度上限。
- Fork 子代理人的工具與權限不可超過父層。
- 指標可比較 fresh 與 fork 的延遲、快取 token 與總成本。

## 相關文件

- [Ch.08 子代理人](08-sub-agents.md)：委派與 subagent
- [Ch.17 效能與容量](17-performance.md)：context 與快取成本
- [SUBAGENT.md](../SUBAGENT.md)：子代理人定義與 `models.json`
