# 子代理人與跨 Agent 委派

這篇說明平台的兩種「把工作交給別人」的方式：同容器內的 subagent，以及跨 Agent 的委派；包含誰能委派、能委派幾層、檔案怎麼交付。適合要設計多 Agent 流程或排查委派結果的人。

## 本篇重點

- 使用者可直接對話任何已登錄的 Agent（direct Session）。開啟委派的 direct Session 可用 `delegate_agent`（一次一個目標）或 `delegate_parallel`（一次 2..`maxParallel` 個不同目標，預設 2、上限 8）。
- 被委派的 Session 一律是 **delegated**：沒有 `list_agents`／`delegate_agent`／`delegate_parallel`，不能再往下委派；只能用本容器的前景 `subagent`，受父 Run 的期限與取消約束，深度上限 1。
- 本機與同儲存域的跨主機委派均直接讀寫同一使用者目錄；`delegate_status.artifacts` 最多列出 8 個完成檔案，由來源驗證後回傳參照。

## 教材對照

[教材第 08 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch08-sub-agents.md)：教材從可見 context、工具、使用者互動與父子生命週期設計子代理人。本平台分開使用獨立插件 pi-subagents 與 A2A 委派；有子程序不等於已繼承教材所有權限與背景工作保證。

## pi 框架提供什麼

- `pi-subagents` 0.34.0：在同一容器內以子程序啟動子代理人，支援單一、平行、鏈式、背景執行。
- 子代理人定義檔：`agents/<id>/agents/*.md`，frontmatter 設定工具、context 繼承（`defaultContext`、`inheritProjectContext`）等。
- 深度由環境變數 `PI_SUBAGENT_MAX_DEPTH` 控制。
- pi 本身沒有跨容器、跨主機委派；這部分由平台實作。

## 本平台怎麼用

### 兩種方式比較

| | 本機 subagent | 跨 Agent 委派 |
|---|---|---|
| 工具 | `subagent` | `delegate_agent`、`delegate_parallel` |
| 執行位置 | 同一 Agent 容器內的子程序 | 目標 Agent 自己的容器，可在其他主機 |
| 給對方的內容 | 由子代理人定義的 frontmatter 決定 | 結構化任務說明＋當回合附件 |
| 誰可以用 | direct 與 delegated 都可（delegated 受限） | 只有開啟委派的 direct Session |

### 誰能委派

| Session | 委派工具 | `subagent` |
|---|---|---|
| direct，`delegation.enabled: true` | `list_agents`、`delegate_agent`，`maxParallel ≥ 2` 時另有 `delegate_parallel` | 前景繼承父 Run 期限；明確要求背景執行時有獨立生命週期 |
| direct，未開啟委派 | 無 | 同上 |
| delegated | 無（只有 `delegate_status`） | 只允許前景單一／平行，數量 ≤ `maxParallel`，期限 ≤ 父 Run 剩餘時間；不可背景、鏈式、排程、管理動作 |

- `agent.json` 的 `delegation.allowedTargets` 可限制可委派的目標；`allowSubagentWhenDelegated: false` 可關閉 delegated 的 `subagent`。
- subagent 深度固定不超過 1（Runner 會把 `PI_SUBAGENT_MAX_DEPTH` 壓到 ≤ 1）。

### 委派如何路由

- 本機目標：Orchestrator A2A Client 讀取 `{endpoint}/.well-known/agent-card.json`，呼叫本機 Runner A2A Server。
- 跨主機目標：Orchestrator A2A Client 讀取 Catalog 的 `a2a.cardUrl`，直接呼叫 Card 宣告的 A2A Server（對方 Runner 或 Gateway）。Card 宣告 delegation profile 時帶單層委派 envelope，否則送標準文字 Task；後者不保證平台 delegated 模式或結構化交接。相同儲存域的跨主機委派支援檔案參照；目標直接讀寫共用 SMB，來源驗證已完成產出，不複製檔案內容。見[對話流程](../ARCHITECTURE.md#對話流程)與 [A2A.md](../A2A.md)。
- 子 Session ID 由「父 Session ＋ 目標 Agent」決定；同一個父 Session 再次委派同一 Agent 會沿用同一個子 Session 與歷史。本機與跨主機使用相同 ID。
- direct Session 委派時帶短效的委派憑證（HMAC 簽章），綁定使用者、來源 Session、Agent 與父 Run 期限；Orchestrator 拒絕 delegated Session 發起委派。

### 結果交接：`delegate_status`

- 被委派者以 `delegate_status` 回報 `success` 或 `needs_confirmation`（附 `remaining` 說明還缺什麼）。
- 有效 `delegate_status` 回報立即終止本次執行；來源仍防禦性檢查回報後的其他工具事件，異常時改為 `needs_confirmation`。
- 上一次委派回報 `needs_confirmation` 時，同一回合不能再委派，必須先詢問使用者。
- SSE 結束卻沒收到終止事件，回 `STREAM_INCOMPLETE`，不當成完成。

### 檔案往返

- **送出**：本輪附件自動合併 filePaths，入口驗證並轉為 fileRefs；本機與相同儲存域的跨主機目標都可直接讀取。
- **交回**：delegate_status.artifacts 最多 8 個使用者根目錄相對路徑；來源驗證共用檔案與類型、計算 SHA-256，再回傳檔案卡，不複製內容。其他原生產出也會出現在使用者檔案清單。
- subagent 的進度、transcript 與插件 artifacts 留在本機 Session 執行資料區。目前 cwd 為 `/agent-data/<userId>`，所有 Agent／Session 共用已驗證使用者檔案樹。AGENTS.md／Skills／工具從 `/agent-config` 載入，程式依 Dockerfile 放置；使用者交付物直接寫入共用根目錄，再以 `link_file` 取得入口下載連結。平台不建立固定分類目錄，詳見[檔案管理](../ARCHITECTURE.md#檔案管理)。

### 前端呈現

- 子 Session 在 Web 上以唯讀方式列出（「委派工作（唯讀）」），要繼續請回到父對話。

程式位置：

- [`container/runner/src/tools/delegate.ts`](../../container/runner/src/tools/delegate.ts)
- [`container/runner/src/tools/delegate-status.ts`](../../container/runner/src/tools/delegate-status.ts)
- [`container/runner/src/tools/managed-subagent.ts`](../../container/runner/src/tools/managed-subagent.ts)
- [`src/a2a/client.ts`](../../src/a2a/client.ts)

## 後續改善與驗收

- 對 direct 背景 subagent 另補持久任務、重啟恢復與刪除政策，不把它混入前景取消保證。
- 繼續依模式驗收 context 繼承、工具限制與子程序停止；fork 快取共享另見第 09 章。

## 相關文件

- [協作](10-coordination.md)：多 Agent 協作流程
- [遠端與跨主機](16-remote.md)：跨主機委派
- [SUBAGENT.md](../SUBAGENT.md)：`pi-subagents` 操作說明
- [AGENT.md](../AGENT.md)：`delegation` 設定
