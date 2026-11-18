# Ch.01 — Agent 架構

教學來源：[ch01-architecture.md](../claude-code-from-source/book/ch01-architecture.md)

## 本章判定

**部分符合。** 已有清楚的 Orchestrator → Runner → pi `AgentSession` → Tool 流程，也有多 Provider 與遞迴委派；但權限模式與使用者級安全邊界沒有等效完成。

## 教學原則

- Agent 核心由 loop、message、tool、permission、state、provider 六個抽象組成。
- 工具應自我描述能力與安全性。
- Permission 應集中為少數 mode，而非散落檢查。
- Subagent 應重用相同 loop，權限提升向父層 bubble。
- 基礎狀態與 UI reactive state 應按存取模式分層。

## Runner 的 pi Agent 設計

```text
HTTP/SSE/WebSocket
      │
      ▼
Orchestrator
  ├─ Auth / Session / File / Task / Insight
  └─ A2A Router / Agent Registry
      │
      ▼
Agent Runner（每個領域一個容器）
  ├─ agent.json
  ├─ AGENTS.md / skills / prompts
  ├─ pi AgentSession + JsonlSessionManager
  ├─ built-in tools + custom tools
  └─ loop/final/compaction extensions
```

配置落點：

- Orchestrator 組裝：[`src/index.ts`](../../src/index.ts)
- Runner 組裝：[`container/runner/src/index.ts`](../../container/runner/src/index.ts)
- Session 建立：[`container/runner/src/session-manager.ts`](../../container/runner/src/session-manager.ts)
- Agent manifest：`agents/<id>/agent.json`
- 行為及領域知識：`agents/<id>/AGENTS.md`、`skills/`
- Compose 生命週期：[`../ARCHITECTURE.md`](../ARCHITECTURE.md)

## 符合項目

- Reference deployment 中的 Agent profiles 各有獨立容器與 manifest；核心可支援 0..N workers。
- AgentSession、JSONL history、SSE event 與工具執行路徑已形成完整主流程。
- `agent.json` 可選 provider/model/baseUrl，支援地端與雲端模型。
- Coordinator profile 可用本機 `pi-subagents`，也可透過 A2A 建立相同 Runner Session。
- ToolDefinition 對工具名稱、描述、參數與 execute 有自我描述基礎。
- Session 依已驗證 userId 建立 `/workspace/<userId>/agent-config` cwd，並在每輪 system prompt 固定注入完整路徑與相對路徑基準；這是模型行為提示，不是 filesystem 硬隔離。

## 需補強／缺陷

- **P0：**沒有 Claude Code 等效的 permission mode、rule resolution 與 per-call approval。
- **P0：**廣泛 built-in `bash/read/write/edit` 使 custom filesystem tool 的路徑限制失效。
- **P0：**每位使用者 workspace 內的 Agent 來源 symlink 都指向同一個可寫 `/agent-config`；任何使用者經 symlink 修改 `agents/<id>` 都會影響同 Agent 的其他使用者與 Session。
- Reference coordinator profile 文字上只負責協調，實際仍可直接寫檔與執行 shell，角色邊界不一致。
- Orchestrator、Runner、pi SDK、Agent 文件的責任雖已分檔，但缺 schema 及契約測試確保一致。
- vendored pi source 為 `0.79.1`，實際 package 為 `0.79.10`，設計依據可能漂移。

## 應採用的設計

1. 建立 `PolicyEngine.decide(subject, agent, session, tool, args)`。
2. 工具風險分級為 read-only、workspace-write、external-mutation、destructive、physical-control。
3. Coordinator profile 降為協調工具集合，worker 才取得受限的操作能力。
4. 使用者級 filesystem/secret/network boundary 由容器或 broker 強制。
5. 每個 AgentSession 保存不可變 config/policy snapshot。

## 驗收

- 新增工具未宣告風險時 fail closed。
- 同一 request 在 Orchestrator、Runner、Tool 層的 user/session/agent identity 一致。
- coordinator 無法直接執行 worker 操作。
- 使用者 A 無法存取使用者 B 的任何 workspace、session 或 secret。
