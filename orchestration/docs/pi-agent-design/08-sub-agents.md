# Ch.08 — 子代理人與跨 Agent 委派

這篇說明平台的兩種「把工作交給別人」的方式：同容器內的 subagent，以及跨 Agent 的委派；包含誰能委派、能委派幾層、檔案怎麼交付。適合要設計多 Agent 流程或排查委派結果的人。

對照教材：*claude-code-from-source* Ch.08 Sub-agents。

## 本篇重點

- **判定：部分符合。**
- 使用者可直接對話任何已登錄的 Agent（direct Session）。開啟委派的 direct Session 可用 `delegate_agent`（一次一個目標）或 `delegate_parallel`（一次 2..`maxParallel` 個不同目標，預設 2、上限 8）。
- 被委派的 Session 一律是 **delegated**：沒有 `list_agents`／`delegate_agent`／`delegate_parallel`，不能再往下委派；只能用本容器的前景 `subagent`，受父 Run 的期限與取消約束，深度上限 1。
- 產出只交付 `delegate_status.artifacts` 列出的檔案（最多 8 個），經 SHA-256 驗證後存回來源；不整包同步工作區。
- 仍缺：權限回報（bubble）、每種 Agent 的成本與 context 預算、Runner 共用密鑰的繞過風險。

## 設計原則（教材的五個維度）

1. **看得到什麼**：父對話、專案規則、Skills、附件。
2. **做得到什麼**：工具 allow／deny 的硬邊界。
3. **怎麼跟使用者互動**：直接詢問、自動拒絕，或往上回報。
4. **和父層的關係**：同步、非同步、fork、取消傳遞。
5. **成本**：模型、思考、context、巢狀深度、token 預算。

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

- 本機目標：Orchestrator 直連本機 Runner。
- 跨主機目標：經對方 Orchestrator（`agent.json` 的 `remoteOrchestrator`／`remoteAgentId`），不直接打遠端 Runner。細節見 [Ch.16](16-remote.md)。
- 子 Session ID 由「父 Session ＋ 目標 Agent」決定；同一個父 Session 再次委派同一 Agent 會沿用同一個子 Session 與歷史。本機與跨主機使用相同 ID。
- direct Session 委派時帶短效的委派憑證（HMAC 簽章），綁定使用者、來源 Session、Agent 與父 Run 期限；Orchestrator 拒絕 delegated Session 發起委派。

### 結果交接：`delegate_status`

- 被委派者以 `delegate_status` 回報 `success` 或 `needs_confirmation`（附 `remaining` 說明還缺什麼）。
- 回報 `delegate_status` 後又呼叫其他工具，該回報不算最終結果，改為 `needs_confirmation`。
- 上一次委派回報 `needs_confirmation` 時，同一回合不能再委派，必須先詢問使用者。
- SSE 結束卻沒收到終止事件，回 `STREAM_INCOMPLETE`，不當成完成。

### 檔案往返

- **送出**：當回合附件自動帶給被委派者。本機用 `/shared/<user>/...` 路徑；跨主機先上傳到目標主機的 FileService。
- **交回**：只交付 `delegate_status.artifacts` 列出的工作區相對路徑（最多 8 個），經路徑與大小檢查、SHA-256 比對後存回來源 FileService，父 Agent 與使用者都可讀取、下載。
- 被委派者改了但沒列入 artifacts 的檔案，以 `[Not delivered]` 告知父 Agent，不會自動同步。

### 前端呈現

- 子 Session 在 Web 上以唯讀方式列出（「委派工作（唯讀）」），要繼續請回到父對話。

程式位置：

- [`container/runner/src/tools/delegate.ts`](../../container/runner/src/tools/delegate.ts)
- [`container/runner/src/tools/delegate-status.ts`](../../container/runner/src/tools/delegate-status.ts)
- [`container/runner/src/tools/managed-subagent.ts`](../../container/runner/src/tools/managed-subagent.ts)
- [`src/orchestrator/a2a-router.ts`](../../src/orchestrator/a2a-router.ts)

## 限制與待補

- 範例協調者 `main` 仍有完整 shell／write／edit，不符合「協調者最小工具」原則。
- 各專業 Agent 的工具集合相似，獨立性主要靠 Prompt 與容器，不是最小能力。
- 沒有權限回報（bubble）；子 Agent 可能直接執行高風險操作。
- 跨 Orchestrator 呼叫與 Runner API 仍依賴整個節點共用的 `A2A_SHARED_SECRET`；Runner 的 shell 讀得到它，可能繞過委派憑證直接呼叫 Runner。因此「禁止遞迴委派」還不是完整的安全邊界。
- `maxParallel` 計數只在單一 Orchestrator 程序內，多副本不共享；沒有每個目標 Agent 的全域並行上限，也沒有依 Agent 類型的 context／token 預算。
- 巨大的子代理人輸出可能塞滿父 Session 的 context。
- 範例 `plan` 子代理人的提示同時說「設計藍圖」與「不要提出解決方案」，角色描述矛盾。
- 部分範例 Skill 引用了沒有提供的 `task(subagent_type=...)` 工具，能力無法執行。

## 建議方向與驗收

每個 Agent 的設定應包含：

- `role`、`allowedDomains`、`tools`、`deniedTools`
- `permissionMode`、`approvalPolicy`
- `modelPolicy`、`contextBudget`、`maxParallelChildren`
- `inputSchema`、`handoffSchema`
- `filesystemScopes`、`networkScopes`、`secretScopes`
- 支援同步／非同步／fork 與取消政策

驗收：

- 靜態檢查所有 Skill 引用的工具都存在。
- 唯讀型 Agent 在作業系統或工具層真的無法寫入。
- 子 Agent 要求高風險操作時只能往上請求核准。
- 父 Session 對子結果有明確的位元組／token 上限。
- 背景子工作完成、取消與 Session 刪除時，都會清理產物與程序。

## 相關文件

- [Ch.09 Fork](09-fork-agents.md)：為什麼不繼承父對話
- [Ch.10 協作](10-coordination.md)：多 Agent 協作流程
- [Ch.16 遠端與跨主機](16-remote.md)：跨主機委派
- [SUBAGENT.md](../SUBAGENT.md)：`pi-subagents` 操作說明
- [AGENT.md](../AGENT.md)：`delegation` 設定
