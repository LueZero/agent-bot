# Ch.06 — 工具與權限

這篇說明 Agent 能用哪些工具、工具從哪裡載入、檔案邊界怎麼控制，以及權限設計目前最大的缺口。適合要新增工具、評估安全風險或準備上線審查的人。

對照教材：*claude-code-from-source* Ch.06 Tools。

## 本篇重點

- **判定：重大缺陷。** 工具定義與 allowlist 已有雛形，但權限模式、核准流程、使用者隔離與結果預算都還沒達到教材要求，是目前最重要的設計缺口。
- 委派相關工具不由 `agent.json.tools` 決定，而是由 Session 類型（direct／delegated）與 `delegation.enabled` 決定。
- 檔案上傳／下載有伺服器端規則；但 Agent 容器內的內建工具仍可繞過自訂工具的路徑限制。

## 設計原則（教材）

- 工具自我描述：schema、是否唯讀、可否並行、權限、呈現方式。
- 執行管線：解析 → 驗證 → 正規化 → 政策 → 核准 → 執行 → 清理 → 結果預算。
- 新工具預設拒絕（fail closed）。
- 權限模式與規則鏈集中決策；子代理人不能自行提權，只能往上回報。
- 工具結果有單次與整段對話的上限。
- 編輯要偵測檔案是否已過期；shell 依輸入內容判斷風險。

## pi 框架提供什麼

- `ToolDefinition`：名稱、描述、JSON schema、`execute`，以及 `executionMode`（例如 `sequential`）。
- 內建工具：`bash`、`read`、`write`、`edit`、`grep`、`find`、`ls`，其中 `read`、`bash` 有個別輸出截斷。
- `createAgentSession()` 的 `tools`（allowlist）、`excludeTools`、`noTools`、`customTools` 參數。
- pi 本身沒有權限模式或核准流程。

## 本平台怎麼用

### 工具來源

| 來源 | 載入方式 | 說明 |
|---|---|---|
| pi 內建工具 | `agent.json.tools` allowlist | `bash`／`read`／`write`／`edit`／`grep`／`find`／`ls` |
| 平台檔案工具 | 每個 Session 建立 | `read_shared_file`、`write_workspace_file`、`link_workspace_file` |
| 委派工具 | 依 Session 類型 | 見下表 |
| `subagent` | `pi-subagents` extension | 平台包一層受控包裝；載入失敗時建立 Session 直接報錯 |
| 自訂工具 | `agents/<id>/tools/*.js`、`*.mjs` | 動態載入，失敗只記警告 |
| Skill 內的腳本 | 模型透過 `bash` 執行 | 不是 `ToolDefinition` |

### 委派工具由 Session 類型決定

| Session | `delegation.enabled` | 會拿到的工具 |
|---|---|---|
| direct | `true` | `list_agents`、`delegate_agent`；`maxParallel ≥ 2` 時另有 `delegate_parallel` |
| direct | 未設定或 `false` | 無委派工具 |
| delegated | 任意 | 只有 `delegate_status`；`agent.json.tools` 含 `subagent` 且未設 `allowSubagentWhenDelegated: false` 時保留受控 `subagent` |

即使 `agent.json.tools` 列了 `delegate_agent` 等名稱，Runner 也會先移除，再依上表加回。

程式位置：[`tools/loader.ts`](../../container/runner/src/tools/loader.ts)、[`agent-config.ts`](../../container/runner/src/agent-config.ts)、[`session-manager.ts`](../../container/runner/src/session-manager.ts)。

### 檔案規則

- 上傳檔案的 MIME 由伺服器依副檔名決定，不採用用戶端宣告；執行檔類型直接拒絕（`415 FILE_TYPE_BLOCKED`）。
- 下載一律 `Content-Disposition: attachment` 並加 `X-Content-Type-Options: nosniff`。
- 自訂工作區工具以 realpath 檢查，阻擋經符號連結寫回 Agent 來源。
- `read_shared_file` 讀文字檔時超過 200 KB 只回前 200 KB。
- 每輪 system prompt 寫明已驗證的 userId、完整 cwd 與相對路徑基準，降低模型寫錯目錄的機率；這是提示，不是授權或沙箱。

## 限制與待補

### P0（上線前必須處理）

- 內建 `bash`／`read`／`write`／`edit` 可用絕對路徑，繞過自訂工具的使用者路徑規則。
- 同一 Agent 容器掛載所有使用者的工作區、Session、共享檔案與 pi 憑證；cwd 不是沙箱。
- `/agent-config` 以可寫方式掛載；自訂工具雖然擋住，內建 shell／write／edit 仍可直接修改共用的 Agent 來源。
- 沒有權限模式（例如 default／plan／auto／bypass／bubble）或集中規則解析。
- 實體控制、破壞性同步、資料庫或訊息佇列寫入，沒有不可偽造的核准憑證。
- Runner API 要求共用密鑰（`X-A2A-Secret`），但 Agent 的 shell 讀得到這個密鑰；API 也不驗證每個 Agent 的身分與 Session 擁有權。

### 其他缺口

- 載入器沒有檢查工具名稱重複、schema 或風險標註；載入失敗不阻擋啟動。
- Python 檔放在 `tools/` 容易被誤認為工具。
- Windows 路徑、UNC 與所有工具一致的正規化路徑檢查尚未完成。
- 自訂工具、委派、subagent 的結果沒有統一的大小與結構預算。
- 沒有每回合／每 Session 的外部副作用與成本配額。

## 建議方向與驗收

平台包裝層至少要求：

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

驗收：

- 沒有風險標註的新工具無法啟動。
- 高風險操作必須「預覽 → 核准 → 執行」，參數改變則核准失效。
- 使用者 A／B 隔離、路徑穿越與符號連結測試通過。
- 單次與累積的工具輸出超限時，存檔並只回傳摘要。
- Python 腳本與 `ToolDefinition` 在目錄與文件上清楚分開。

## 相關文件

- [Ch.01 架構](01-architecture.md)：權限在整體中的位置
- [Ch.12 擴充](12-extensibility.md)：自訂工具與 Skills
- [Ch.16 遠端與跨主機](16-remote.md)：Runner 認證缺口
- [AGENT.md](../AGENT.md)：工具檔格式與內建工具名稱
- [SECURITY.md](../SECURITY.md)：安全政策
