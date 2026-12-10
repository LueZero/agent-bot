# 工具與權限

這篇說明 Agent 能用哪些工具、工具從哪裡載入、檔案邊界怎麼控制，以及檔案 API 與容器工具各自的邊界。適合要新增工具、評估安全風險或準備上線審查的人。

## 本篇重點

- 工具由來源配置、Session 模式與平台註冊組成；檔案 API 與 link_file 另有路徑驗證。
- 委派相關工具不由 `agent.json.tools` 決定，而是由 Session 類型（direct／delegated）與 `delegation.enabled` 決定。
- 檔案上傳／下載有伺服器端規則；但 Agent 容器內的內建工具仍可繞過自訂工具的路徑限制。

## 教材對照

[教材第 06 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch06-tools.md)：教材把 schema、准入、權限與結果處理列為工具執行契約。本平台已有 ToolDefinition、模式白名單與部分檔案檢查；工具存在、模型知道規則與工具被授權是不同事情。

## pi 框架提供什麼

- `ToolDefinition`：名稱、描述、JSON schema、`execute`，以及 `executionMode`（例如 `sequential`）。Runner 從 `typebox` 匯入 `Type` 並傳給自訂工具工廠，不從 `pi-ai` 匯入。
- 內建工具包括 `bash`、`powershell`、`read`、`write`、`edit`、`grep`、`find`、`ls`；工具仍受 Agent 白名單與容器已安裝程式限制。
- `createAgentSession()` 的 `tools`（allowlist）、`excludeTools`、`noTools`、`customTools` 參數。

## 本平台怎麼用

### 工具來源

| 來源 | 載入方式 | 說明 |
|---|---|---|
| pi 內建工具 | `agent.json.tools` allowlist | `bash`／`read`／`write`／`edit`／`grep`／`find`／`ls` |
| 平台檔案工具 | 每個 Session 建立 | `link_file` |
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

委派工具依上表由平台決定。`agent.json.tools` 只接受確切名稱，不接受 Pi 的 `*` 比對或 `+`／`-` 修飾語法。

程式位置：[`tools/loader.ts`](../../container/runner/src/tools/loader.ts)、[`agent-config.ts`](../../container/runner/src/agent-config.ts)、[`session-manager.ts`](../../container/runner/src/session-manager.ts)。

### 結果卡資料流

- **格式共用，內容由工具決定。** Runner 驗證 `details.presentation` 後，將展示資料放進既有 `tool_end.presentations`。平台不判斷代理人或工具名稱，也不讓模型生成或轉抄卡片。[回傳格式與範例](../AGENT.md#自訂工具結果卡)
- **委派回到父對話。** `delegate_agent` 和 `delegate_parallel` 收集子代理人已成功回傳的卡片，隨委派工具的最終結果帶回發起對話，每個工具結果最多八張。沿用既有委派權限；外部 A2A 只回傳純文字時，不會自動產生卡片。
- **重新整理不重跑工具。** Web 即時顯示工具事件，重新整理時從對話歷史讀取相同的 `toolPresentation` 區塊。指向外部服務的連結只提供導覽，操作授權由該服務判定。
- **送交驗證沿用現有對話。** 選用的 `review.fields` 隨卡片保存。使用者點擊後，Web 把選定卡片的欄位附入原對話的下一輪，因此不依賴模型記得舊結果或從摘要找回資料。唯讀委派子對話只顯示欄位；從父對話送交時，沿用父代理人的工具和委派權限，不替使用者核准、不改工具權限。

### 檔案規則

- 上傳檔案的 MIME 由伺服器依副檔名決定，不採用用戶端宣告；執行檔類型直接拒絕（`415 FILE_TYPE_BLOCKED`）。
- 下載一律 `Content-Disposition: attachment` 並加 `X-Content-Type-Options: nosniff`。
- File API 與 link_file 檢查相對路徑及每層符號連結，避免越出目前儲存使用者目錄。
- 每輪 system prompt 寫明已驗證的 userId、完整 cwd 與相對路徑基準，降低模型寫錯目錄的機率；這是提示，不是授權或沙箱。

目前 cwd 為 `/agent-data/<userId>`，所有 Agent／Session 共用已驗證使用者檔案樹。AGENTS.md／Skills／工具從 `/agent-config` 載入，程式依 Dockerfile 放置；使用者交付物直接寫入共用根目錄，再以 `link_file` 取得入口下載連結。平台不建立固定分類目錄，詳見[檔案管理](../ARCHITECTURE.md#檔案管理)。

## 後續改善與驗收

- 統一的逐次工具授權／核准及結果大小預算待設計；保留現有模式與 capability 檢查。
- 對新增工具驗收參數錯誤、拒絕、取消與過大結果；shell 的使用者可見範圍依架構後續隔離設計處理。

## 相關文件

- [架構](01-architecture.md)：權限在整體中的位置
- [擴充](12-extensibility.md)：自訂工具與 Skills
- [遠端與跨主機](16-remote.md)：Runner 認證
- [AGENT.md](../AGENT.md)：工具檔格式與內建工具名稱
- [SECURITY.md](../SECURITY.md)：安全政策
