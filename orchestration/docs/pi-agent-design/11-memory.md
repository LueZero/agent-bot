# Ch.11 — 跨 Session Memory

教學來源：[ch11-memory.md](../claude-code-from-source/book/ch11-memory.md)

## 本章判定

**未設計。** 現有 JSONL、Session metadata、Skills 與 Insights 不等同於可治理的跨 Session Agent Memory。

## 教學原則

- Memory 按 project/user/team 等 scope 隔離。
- 只保存不可由現況輕易重新推導、且未來有價值的資訊。
- frontmatter 保存 type、description、provenance、timestamp。
- recall 可用獨立低成本 LLM side-query。
- 舊記憶標示 staleness，不盲目當成事實。
- `MEMORY.md` 只作永遠載入的索引，內容按需讀取。
- append-only daily log 需 consolidation lock。
- 背景抽取是安全網，不可重複保存。
- 路徑解析與 enable chain 是安全邊界。

## 現有相近能力

- Runner JSONL：同一 Session 的完整對話歷史。
- Session metadata：user、agent、activity、usage。
- Skills/AGENTS：部署者提供的靜態知識。
- Workspace：使用者可保存產物。

以上皆未提供「Agent 可在未來 Session 主動 recall 的受治理記憶」契約。

## 未設計項目

- Memory taxonomy：user preference、project fact、feedback、reference、team knowledge。
- user/project/team namespace 與 ACL。
- provenance、confidence、created/verified time。
- derivability test、敏感資料禁止保存與 retention。
- staleness warning、更新、刪除、忘記權。
- `MEMORY.md` index 與按需載入。
- recall side-query、成本與 Prompt Injection 防護。
- concurrent consolidation lock。
- Memory export/audit。

## 採用前設計

建議採 file-based memory，但檔案操作必須經 memory service，不給模型任意 shell：

```text
memory/<tenant>/<project>/
  MEMORY.md
  preferences/<id>.md
  feedback/<id>.md
  references/<id>.md
  daily/YYYY-MM-DD.md
```

每個檔案 frontmatter 至少包含 `id/type/owner/project/sourceSession/createdAt/verifiedAt/sensitivity`。

寫入流程：candidate → policy/derivability/sensitivity check → preview → user consent（敏感類型）→ atomic write → index update。

Recall 流程：query → scope filter → relevance → staleness annotation → content budget → model。

## 驗收

- user/project/team scope 無法交叉讀取。
- 刪除記憶後 index、cache、derived copy 同步消失。
- 可追溯每段記憶的來源 Session。
- 過期記憶會標示並要求重新驗證。
- Memory 內容視為資料，不可提升工具權限。
