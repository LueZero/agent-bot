# Ch.18 — 採用決策與整體完成定義

教學來源：[ch18-epilogue.md](../claude-code-from-source/book/ch18-epilogue.md)

## 本章判定

**有條件採用。** 已採用 event/loop、file-based Session、self-describing tools、multi-agent 與 Skills；但不應複製 Claude Code 全部複雜度，也不能把文字規則當成已完成的安全能力。

## 五項架構選擇對照

| Claude Code 選擇 | 現況 | 決策 |
|---|---|---|
| Generator/event loop | pi AgentSession events + Runner SSE | 保留；補 typed terminal/lifecycle |
| File-based memory | 只有 JSONL Session，無跨 Session Memory | Memory 另做 ADR |
| Self-describing tools | ToolDefinition 有 schema，缺 risk/policy metadata | 擴充 wrapper |
| Fork agents/cache share | 目前 fresh subagent/A2A | 先量測，再決定 |
| Hooks over plugins | 有 pi extensions，無 user hook system | 只在有治理需求時導入 |

## 可直接移植的原則

- 明確 state transition、timeout、retry cap、abort。
- Tool schema、最小權限、結果預算。
- Context 分層保護與 Prompt Cache 穩定。
- Subagent 五維設計。
- 有界 queue/map/dedup。
- File-based 可檢查知識。
- Skills 漸進揭露與 trust snapshot。
- Remote read/write channel 分離。

## 不應直接複製

- 為 terminal UI 打造的 renderer/keybinding，在沒有 TUI 時不必實作。
- 未證明 provider cache 收益前，不建構複雜 fork。
- 沒有標準外部工具需求前，不一次支援全部 MCP transports/OAuth。
- 小規模部署不需完整 swarm/mailbox，但 queue、identity、cancel 仍需硬邊界。
- 地端模型不應照搬雲端 token cost 假設，需改量測 GPU/queue。

## 當前設計完成度

- 功能完成度：約 74%。
- 生產安全完成度：約 43%。
- 定位：受信任內網、受控 Beta。
- 主要阻擋：工具／使用者隔離、Runner auth、Session path、危險操作 approval。

## 擴充決策順序

1. 先關閉 P0：Runner network/auth、Session path、filesystem/secret boundary、approval。
2. 建立 Agent/Skill/Tool schema 與契約測試。
3. 收斂 Session lifecycle、concurrency、budget 與 observability。
4. 修正每個 Agent 的 capability drift。
5. 再以 ADR 決定 Memory、Fork、MCP、UI/Input。

## Definition of Done

一個 pi Agent 只有在下列條件全部成立才算設計完成：

- 角色、輸入、輸出、工具、資料、網路、秘密與成本邊界皆在 manifest。
- 行為提示與程式 enforcement 一致。
- 讀取、寫入、破壞性與實體控制有不同 policy。
- Session create/run/compact/delegate/abort/delete 全生命週期可測。
- 失敗、取消、重試、核准、部分完成都有 typed state。
- 相關 Skills 所需能力確實存在。
- 文件指向實際版本及配置，不用 `latest` 或過期範例。
- 安全、隔離、成本與可觀察性測試進入 CI。

完成以上條件後，才重新評估 production-ready；不是以 Agent 數量或 Skill 數量判定。
