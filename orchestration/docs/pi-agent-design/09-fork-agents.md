# Ch.09 — Fork Agents 與 Prompt Cache

教學來源：[ch09-fork-agents.md](../claude-code-from-source/book/ch09-fork-agents.md)

## 本章判定

**未設計。** Reference coordinator 的 `plan` subagent 使用 `defaultContext: fresh`，A2A 也只傳新的 handoff prompt；沒有可驗證的父對話 byte-identical prefix、fork prevention 與 cache economics。

## 教學原則

- Fork child 繼承父 system prompt、tools、messages 與 Context，重用 byte-identical cache prefix。
- 在繼承 prefix 後附加 fork boilerplate，不能改動前綴。
- 明確禁止 recursive fork。
- fork 可由同步轉背景，但需獨立 lifecycle。
- Context 不相似、權限不同或不需父歷史時不應 fork。
- 是否 fork 應由 token/cache economics 決定，而非只追求方便。

## 現有配置

- Reference plan profile 設 `defaultContext: fresh`。
- `inheritProjectContext: true` 只代表專案 Context，不等於完整父 message prefix。
- A2A `buildDelegationPrompt()` 重新組合 task/handoff protocol，不保留父 API request prefix。
- 子程序使用 `models.json` 解析 provider/baseUrl，但其 contextWindow/maxTokens 與 coordinator manifest 不同。

## 符合項目

- 有 sync/async subagent 關係與 child artifacts。
- 有深度／背景能力可由 pi-subagents frontmatter 控制。
- A2A 刻意使用最小 handoff，可避免無關父 Context；這是合理的 non-fork 模式。

## 未設計項目

- Fork context snapshot 及父子 message identity。
- Byte-identical stable prompt prefix 測試。
- Recursive fork prevention 的平台規則。
- Fork child 的 cacheRead/cacheWrite 成本追蹤。
- sync → async 轉換與父 Abort 關係的明確契約。
- 何時使用 fresh、inherit、fork 的路由 policy。

## 採用決策建議

目前地端模型的 cache 能力與計費方式未被文件化，因此不應直接複製 Claude Code fork。先量測：

1. provider 是否支援 prefix cache；
2. 父 Context 平均大小與 child 所需比例；
3. cache hit 對 latency/GPU KV cache 的實際收益；
4. fork 對資料最小化及權限隔離的負面影響。

若收益不明，正式 ADR 可決定「A2A 一律 fresh structured handoff，本機 subagent 只在明確需要時 inherit」，並將 Fork 標為不採用，而不是假設已有。

## 驗收（若採用）

- Fork 前後穩定 prefix byte-by-byte 相同。
- child 不可再次 fork，除非 manifest 明確允許且有深度上限。
- fork child 工具／permission 不可超過 parent。
- metrics 可比較 fresh 與 fork 的 latency、cache tokens、總成本。
