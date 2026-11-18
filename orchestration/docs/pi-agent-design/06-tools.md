# Ch.06 — Tool Pipeline 與 Permission

教學來源：[ch06-tools.md](../claude-code-from-source/book/ch06-tools.md)

## 本章判定

**重大缺陷。** 工具定義與 allowlist 已有雛形，但 permission、approval、使用者隔離與 aggregate result budget 尚未達 Claude Code 教學要求；這是目前最重要的設計缺口。

## 教學原則

- ToolDefinition 自我描述 schema、read-only、concurrency、permission 與 rendering。
- 執行管線需涵蓋 parse、validate、normalize、policy、approval、execute、cleanup、result budget。
- 新工具 fail closed。
- Permission mode 與 rule chain 統一決策。
- Subagent 無法自行提升權限，只能 bubble。
- 工具結果有 per-tool 與 per-conversation 上限。
- Edit 要有 staleness detection，Bash 依輸入判斷風險。

## 現有工具來源

| 來源 | 載入方式 | 現況 |
|---|---|---|
| pi built-ins | `agent.json.tools` allowlist | `bash/read/write/edit/grep/find/ls` |
| Runner tools | per-session factory | delegate、shared/workspace file |
| Agent custom tools | `tools/*.js`、`*.mjs` dynamic import | 載入失敗只 warning |
| pi-subagents | extension path | coordinator profile 可選擇暴露 `subagent` |
| Skills 中腳本 | 模型透過 bash 呼叫 | 不是 ToolDefinition |

配置落點：[`tools/loader.ts`](../../container/runner/src/tools/loader.ts)、[`agent-config.ts`](../../container/runner/src/agent-config.ts)、各 `agents/<id>/agent.json`。

## 符合項目

- Tool 有名稱、描述、JSON schema、execute。
- manifest 可 allowlist/exclude/noTools。
- custom read/write/link 工具有初步 lexical path 與 user workspace 規則。
- Runner 每輪 system prompt 注入已驗證 userId、完整 cwd 與相對路徑基準，降低本地模型切錯 workspace 的機率；此提示不等同工具授權或沙箱。
- built-in read/bash 有個別輸出截斷。
- loop guard 能觀察重複工具呼叫。

## P0 缺陷

- 所有 Agent 普遍擁有 built-in `bash/read/write/edit`；可用絕對路徑繞過 custom tool 的 user path policy。
- 同一 Agent 容器掛載全部使用者 workspace/session/shared 及 pi auth；cwd 不是沙箱。
- `/agent-config` 以 read-write 掛載，per-user workspace 的來源 symlink 會寫回共享 `agents/<id>`；custom workspace 工具雖以 realpath 阻擋來源連結，built-in shell/write/edit 仍可直接修改。
- 沒有 `default/plan/auto/bypass/bubble` 等 permission mode 或中央 rule resolution。
- Reference action/remote/data-connector profiles 中的實體控制、破壞性同步與 DB/MQ mutation 沒有不可偽造 approval token。
- Runner 直接端點沒有 auth 時，可繞過 Orchestrator policy。

## 其他缺口

- Loader 未完整驗證重複工具名、schema、risk metadata；載入錯誤 fail open。
- Python 檔放在 `tools/` 會造成「看似工具、實為腳本」的契約混淆。
- custom workspace 工具有 symlink/realpath containment，但 built-in 工具不受該檢查；Windows path、UNC 與全工具一致的 canonical containment 仍未完成。
- custom/A2A/subagent 結果沒有統一大小及結構預算。
- 沒有每 Turn/Session 的外部副作用與成本 quota。

## 目標 ToolDefinition

除 pi 原有欄位外，平台 wrapper 至少要求：

```ts
{
  name,
  schema,
  risk: "read_only" | "workspace_write" | "external_mutation" | "destructive" | "physical_control",
  concurrencyKey(args),
  idempotencyKey(args),
  maxResultBytes,
  requiredScopes,
  prepare(args),
  execute(approvedPlan)
}
```

## 驗收

- 無 risk metadata 的新工具無法啟動。
- 高風險操作必須 preview → approval → commit，參數改變即失效。
- A/B 使用者隔離及 traversal/symlink 測試通過。
- 單次與累積工具輸出超限時落檔並只回傳摘要。
- Python scripts 與 ToolDefinition 在目錄及文件上清楚分離。
