# Ch.08 — Subagents 與獨立領域 Agents

教學來源：[ch08-sub-agents.md](../claude-code-from-source/book/ch08-sub-agents.md)

## 本章判定

**部分符合。** Coordinator profile 可使用 `pi-subagents` 本機子代理人，平台另支援 0..N 個獨立 Runner 的 A2A 委派；Context、工具、父子關係已有配置，但 permission、成本、清理與 capability contract 未完全閉環。

## 教學五個設計維度

1. **看得到什麼：**父 Context、專案規則、Skills、attachments。
2. **做得到什麼：**tools/disallowedTools 的硬邊界。
3. **如何與使用者互動：**直接詢問、auto-deny 或 bubble。
4. **與父層關係：**sync、async、fork、abort propagation。
5. **成本：**model、thinking、Context、巢狀深度與 token budget。

## Agent 的兩種委派

| 類型 | 實作 | Context | 執行位置 |
|---|---|---|---|
| 本機 subagent | `pi-subagents 0.34.0` | 由 subagent frontmatter 決定；reference plan profile 為 `fresh` | coordinator 容器內 child process |
| 領域 A2A | `delegate_agent` → Orchestrator → target Runner | 結構化 prompt + 選定 attachments | 獨立 Agent 容器／可遠端 |

配置落點：

- `agents/<coordinator-id>/agents/*.md`
- [`container/runner/src/tools/delegate.ts`](../../container/runner/src/tools/delegate.ts)
- [`container/runner/src/tools/delegate-status.ts`](../../container/runner/src/tools/delegate-status.ts)
- [`src/orchestrator/a2a-router.ts`](../../src/orchestrator/a2a-router.ts)

## 符合項目

- A2A 子 Agent 使用相同 Runner/AgentSession loop。
- sync/async、timeout、abort、status/artifacts 有基礎設計。
- 每個領域 Agent 有獨立 AGENTS、Skills、model config 與容器。
- `delegate_status` 提供 success/needs_confirmation 的結構化 handoff。
- Coordinator profile 可配置 routing Skill 與 worker capability registry。

## 需補強／缺陷

- Reference coordinator profile 仍擁有完整 shell/write/edit，不符合 coordinator 最小工具邊界。
- 所有專業 Agent 工具集合相似，獨立性主要是 Prompt／容器，不是最小能力。
- 沒有 permission bubble；子 Agent 可能直接執行高風險操作。
- A2A 的 shared secret 是 node-wide trust，附件與 user identity 沒有強簽章 claim。
- Model/context/token/parallelism budget 未以每種 Agent 型別硬限制。
- parent 結果可被巨大 subagent output 填滿 Context。
- `plan.md` 同時說「設計藍圖」與「不要提出解決方案，只描述現況」，角色契約矛盾。
- Reference deployment 有 Skill 引用未暴露的 `task(subagent_type=...)`，能力不可執行。
- Reference coordinator 的示範／測試 Skills 不應保留於 production manifest。

## 每個獨立 Agent 應有的 manifest contract

- `role`、`allowedDomains`、`tools`、`deniedTools`
- `permissionMode`、`approvalPolicy`
- `modelPolicy`、`contextBudget`、`maxParallelChildren`
- `inputSchema`、`handoffSchema`
- `filesystemScopes`、`networkScopes`、`secretScopes`
- `supportsSync/Async/Fork`、`abortPolicy`

## 驗收

- 靜態檢查所有 Skill 引用的工具都存在。
- Verification/read-only agent 在 OS/tool 層無法寫入。
- 子 Agent 要求高風險操作時只能 bubble approval。
- 父 Session 對子輸出有明確 byte/token budget。
- Async child 完成、取消與 Session 刪除都會清理 artifacts/process。
