# 子代理人

這份文件說明如何在代理人容器內使用 `pi-subagents` 的子代理人（subagent）：它是什麼、平台加了哪些限制、如何定義與呼叫，以及紀錄與模型設定放在哪裡。適合要替代理人開啟 `subagent` 工具或撰寫子代理人定義的開發者。

套件版本：`pi-subagents 0.34.0`（以 [`container/runner/package.json`](../container/runner/package.json) 為準）。設計背景見 [Ch.08 Subagents](pi-agent-design/08-sub-agents.md)、[Ch.09 Fork Agents](pi-agent-design/09-fork-agents.md)、[Ch.10 Coordination](pi-agent-design/10-coordination.md)。

## 目錄

- [它是什麼](#它是什麼)
- [如何啟用](#如何啟用)
- [平台限制](#平台限制)
- [定義自訂子代理人](#定義自訂子代理人)
- [內建子代理人（套件提供，不需定義）](#內建子代理人套件提供不需定義)
- [呼叫方式（工具參數）](#呼叫方式工具參數)
- [背景執行（僅 direct Session）](#背景執行僅-direct-session)
- [壓縮機制與子代理人](#壓縮機制與子代理人)
- [紀錄與 artifacts](#紀錄與-artifacts)
- [SESSION 管理](#session-管理)
- [models.json](#modelsjson)

---

## 它是什麼

**子代理人**讓代理人在**同一個容器內**啟動一個獨立的子 `pi` CLI 程序，交給它聚焦型任務，再取回結果。它和平台跨容器的委派（`delegate_agent`／`delegate_parallel`）是不同機制：

| | `subagent` | `delegate_agent`／`delegate_parallel` |
|---|---|---|
| 通訊方式 | 容器內啟動子程序 | 經 Orchestrator 跨容器（可跨主機）呼叫 |
| 適合 | 同一代理人內的角色分工（規劃、偵察、審查） | 交給其他專業代理人；獨立任務可同時派給多個代理人 |
| 在 Orchestrator 可見 | 否，只是父 Session 內的一次工具呼叫 | 是，產生唯讀的 child Session |
| 被委派的 Session 可用 | 可以（僅前景，見下方限制） | 不可以 |

---

## 如何啟用

1. 在代理人的 `agent.json` 的 `tools` 加入 `"subagent"`。
2. 開新對話即可使用。base image 已預裝 `pi-subagents`，Runner 建立 Session 時自動載入；若套件缺失或載入失敗，Session 建立會明確報錯，不會假裝工具可用。
3. 被委派（delegated）的 Session 預設也可使用；若不希望如此，在 `agent.json` 設 `"allowSubagentWhenDelegated": false`。

Runner 已處理的部分（不需另外設定）：

- 容器 entrypoint 設定 `PI_CODING_AGENT_DIR=/agent-config`，子程序從這裡讀取設定。
- 子程序的模型解析：代理人有 `models.json` 時直接使用；地端模型代理人沒有時由 Runner 自動產生（見 [models.json](#modelsjson)）。

---

## 平台限制

平台會把 `subagent` 工具包裝成受管版本。direct 與 delegated Session 的差異如下：

| 項目 | direct Session | delegated Session |
|---|---|---|
| 前景 single／parallel | ✅ | ✅ |
| 前景 chain | ✅ | ❌ |
| 背景（`async: true`）、排程、管理／resume 動作 | ✅（由插件管理，生命週期獨立） | ❌ |
| `share` | 依插件 | ❌（強制 `false`） |
| `clarify` | 依插件 | 強制 `false` |

所有**前景**呼叫都遵守：

- **期限與取消**：`timeoutMs`／`maxRuntimeMs` 不超過父 Run 的剩餘期限；未指定時使用剩餘期限。父 Run 取消時取消訊號會傳給子程序。
- **數量**：一批任務數（含 `count` 重複次數）為 1..`delegation.maxParallel`（預設 2、上限 8）。
- **紀錄位置**：子程序 Session 寫在 `/sessions/<sessionId>/subagent-runs/<parentRunId>/`。
- **不產生 artifacts**：固定 `artifacts: false`（見 [紀錄與 artifacts](#紀錄與-artifacts)）。

其他規則：

- **巢狀深度上限 1**：Runner 把 `PI_SUBAGENT_MAX_DEPTH` 限制在 1 以內（可設更嚴格的 0），子代理人不能再啟動子代理人。
- **不允許偷偷背景化**：插件設定（`$PI_CODING_AGENT_DIR/extensions/subagent/config.json`）若為 `forceTopLevelAsync: true`，Session 建立會失敗；delegated Session 另外要求 `intercomBridge.mode` 為 `off`。
- **背景工作不跟著 Run 結束**：direct Session 明確要求的背景工作有獨立生命週期，不能視為隨互動 Run 一起完成或清除。
- 子程序內部的模型重試與 provider 設定由插件管理，平台不改寫共用 CLI 設定；平台保證的是前景呼叫的期限與取消傳遞，不保證所有孫程序都已終止。
- 子程序與父代理人同在一個容器，Runner API 的共用密鑰仍可被 shell 讀取，不是安全隔離邊界。見 [SECURITY.md](SECURITY.md#agent-runner-網路現況)。

時間設定來自 [`agents/runtime-policy.json`](../agents/runtime-policy.json)，見 [執行政策](requirements/00001/DESIGN-SPEC.md#9-唯一執行政策設定)。

---

## 定義自訂子代理人

在 `agents/<id>/agents/<name>.md` 建立 Markdown 檔，`---` 之間是 frontmatter，之後是子代理人的系統提示。Runner 會自動探索 `/agent-config/agents/`。

```markdown
---
name: planner
description: 任務規劃師，將需求拆解成子任務清單
tools: read
systemPromptMode: replace
defaultContext: fork
---

你是任務規劃師。根據對話上下文，輸出結構化執行計畫。
```

### 常用欄位

| 欄位 | 說明 |
|---|---|
| `name` | 呼叫名稱，如 `subagent({ agent: "planner" })` |
| `description` | 越具體越好，父代理人靠這段決定何時選用 |
| `tools` | **逗號分隔字串**（不可寫成 YAML 陣列）；省略時使用 pi 的一般內建工具 |
| `model` | 省略時沿用父 Session 的模型；也可指定 `provider/model`。子程序都從 [models.json](#modelsjson) 解析模型 |
| `fallbackModels` | 逗號分隔的備援模型，provider 失敗（額度、認證、逾時、模型不可用）時依序嘗試 |
| `thinking` | 思考強度（`off`／`low`／`medium`／`high`／`xhigh`） |
| `systemPromptMode` | `replace`（只用本檔）或 `append`（附加在 pi 基礎提示後） |
| `inheritProjectContext` | `true` 保留 `AGENTS.md` 等專案指令；自訂子代理人預設不繼承 |
| `inheritSkills` | `true` 讓子代理人看到技能清單 |
| `skills` | 直接指定要提供的技能（不受 `inheritSkills` 影響） |
| `defaultContext` | `fresh`（全新空白）或 `fork`（從父 Session 目前狀態分支） |
| `output` | 預設輸出檔路徑（如 `context.md`） |
| `defaultProgress` | `true` 時維護 `progress.md` 追蹤進度 |
| `completionGuard` | 純讀取／諮詢型，或帶 `bash` 的驗證型代理人設 `false` |
| `maxSubagentDepth` | 進一步限制巢狀深度（只能比繼承值更嚴格） |

---

## 內建子代理人（套件提供，不需定義）

| 名稱 | 用途 |
|---|---|
| `scout` | 快速掃描程式碼，回傳入口點、資料流、風險 |
| `planner` | 依現有 context 輸出具體實作計畫（不修改程式碼）|
| `worker` | 執行實作，修改檔案並驗證 |
| `reviewer` | 對照任務／計畫審查程式碼，找問題、邊界條件與簡化機會 |
| `oracle` | 挑戰假設、提供第二意見，不修改檔案 |
| `context-builder` | 比 scout 更深入的 context 蒐集，產出 `context.md` 與 `meta-prompt.md` |
| `delegate` | 輕量通用委派，行為接近父 Session |

內建子代理人預設沿用父 Session 的模型；同名的自訂定義會覆蓋內建版本。

---

## 呼叫方式（工具參數）

以下範例中，標示「僅 direct」的寫法在 delegated Session 會被拒絕。

```jsonc
// 單一代理人（前景，等待結果；期間父 Session 忙碌）
{ "agent": "scout", "task": "偵察目前工作區" }

// fork context（從父 Session 目前狀態分支）
{ "agent": "planner", "task": "規劃修改計畫", "context": "fork" }

// 平行執行（前景；任務數不超過 delegation.maxParallel）
{ "tasks": [
    { "agent": "reviewer", "task": "檢查正確性" },
    { "agent": "reviewer", "task": "檢查測試覆蓋" }
  ]
}

// 長輸出存檔（父 Session 只收到路徑，不消耗大量 context）
{ "agent": "scout", "task": "完整偵察", "output": "context.md", "outputMode": "file-only" }

// 鏈式執行（僅 direct，前景）
{ "chain": [
    { "agent": "scout", "task": "偵察現況", "as": "ctx" },
    { "agent": "planner", "task": "規劃：{outputs.ctx}" }
  ]
}

// 背景執行（僅 direct，立即回傳 runId）
{ "agent": "scout", "task": "全面掃描", "async": true }
```

---

## 背景執行（僅 direct Session）

| | 前景（預設） | 背景（`async: true`）|
|---|---|---|
| 父回合何時結束 | 等子代理人完成 | 立刻結束並回傳 runId |
| 前台能否繼續傳訊息 | ❌ 回 `SESSION_BUSY` | ✅ |
| 期限 | 受父 Run 剩餘期限約束 | 獨立生命週期，由插件管理 |
| 適合 | 需要立即拿到結果 | 長時間偵察 |

- 觸發方式：明確要求背景執行，例如「請在背景偵察工作區（用 async 模式）」。
- 查詢狀態：請代理人呼叫 `subagent({ action: "status" })`，會列出 runId、進度與用量。
- **完成通知限制**：前台不會主動推送背景完成通知；需要知道結果時請主動詢問狀態。
- 背景執行仍會寫入 `.pi-subagents/artifacts`，見下方 [紀錄與 artifacts](#紀錄與-artifacts)。

---

## 壓縮機制與子代理人

- 每個子代理人在自己的子程序與 Session 中執行，**不影響父 Session 的壓縮**。子程序是短暫的任務型程序，不需要對它們管理壓縮。
- 子代理人的輸出會以工具結果加入父 Session，多次呼叫後父 Session 的 context 會增長，這是預期行為；接近上限時父 Session 會正常壓縮。
- 控制增長：用 `output` 搭配 `outputMode: "file-only"`，父 Session 只收到檔案路徑。

```jsonc
{ "agent": "scout", "task": "完整偵察所有檔案", "output": "context.md", "outputMode": "file-only" }
```

更多分析見 [COMPACTION.md](COMPACTION.md#子代理人subagent對主對話-context-的影響)。

---

## 紀錄與 artifacts

| 執行方式 | 子程序紀錄 | `.pi-subagents/artifacts` |
|---|---|---|
| 受管的前景呼叫（direct 與 delegated） | `/sessions/<sessionId>/subagent-runs/<runId>/` | 不寫入（固定 `artifacts: false`） |
| direct 明確要求的背景執行 | 插件的暫存目錄 | 由插件寫入使用者工作區 |

- 前景呼叫的完整子代理人對話保存在主機的 `data/sessions/agents/<agentId>/<sessionId>/subagent-runs/<runId>/run-<n>/session.jsonl`。
- `.pi-subagents` 位於使用者工作區內（同一使用者的所有對話共用）。它是 Runner 內部狀態：**不會出現在工作區檔案清單**，也不列入委派產出比對。
- 插件不會自動清除 `.pi-subagents/artifacts`，因此 Runner 每次建立 Session 時刪除其中**超過 7 天**的檔案。

---

## SESSION 管理

每個 Session 使用獨立子目錄，相關產物都放在其中：

```
data/sessions/agents/<agentId>/<sessionId>/
  <sessionId>.jsonl           ← 主 Session 對話歷史
  <sessionId>.meta.json       ← userId、mode 等中繼資料
  subagent-runs/<runId>/      ← 前景子代理人的完整子 Session
```

- **刪除**：前台呼叫 `DELETE /api/sessions/:id` 後，Runner 遞迴刪除整個 `<sessionId>/` 目錄，連同 `subagent-runs` 一併清除。
- **背景執行的暫存目錄**（`<tmpdir>/pi-subagents-<scope>/async-subagent-runs/`）不在 `SESSIONS_DIR` 管理範圍內，由插件在啟動時清除 24 小時以上的舊紀錄。

---

## models.json

子代理人是獨立的 `pi` CLI 子程序，**只會從 `$PI_CODING_AGENT_DIR/models.json`（容器內 `/agent-config/models.json`）解析模型**。

| 代理人目錄 | 子程序使用的設定目錄 | 模型設定來源 |
|---|---|---|
| 有 `agents/<id>/models.json` | `/agent-config`（不變） | 該檔，由代理人擁有者維護 |
| 沒有 `models.json`，且 `agent.json` 有 `baseUrl`（地端模型） | Runner 產生的鏡像目錄（預設 `<tmpdir>/pi-subagent-agent`，可用 `PI_SUBAGENT_CHILD_AGENT_DIR` 覆寫） | Runner 依 `agent.json` 產生；`contextWindow`／`maxTokens` 使用與父 Session 相同的有效上限 |

自動產生的運作方式：

- 鏡像目錄以 symlink 對應 `/agent-config` 的所有項目（`AGENTS.md`、skills、settings 等），只額外放入產生的 `models.json` 與 `pi-child` 包裝程式。
- Runner 透過 `PI_SUBAGENT_PI_BINARY` 讓插件改用 `pi-child` 啟動子程序；`pi-child` 只改變子程序的 `PI_CODING_AGENT_DIR`。代理人原始目錄不會被寫入。
- 模型伺服器實際載入的 context 變動時，Runner 會同步更新產生的 `models.json`。
- `apiKey` 為 `env:VAR` 時寫成 `${VAR}`，由子程序在執行時讀取環境變數，不把金鑰寫進檔案。

Runner **不介入**的情況：

- 代理人目錄已經有 `models.json`。
- 管理者自行設定了 `PI_SUBAGENT_PI_BINARY`。
- 雲端模型（沒有 `baseUrl`）。

> 若子程序回報 `Model "<provider>/<model>" not found`，請確認上述哪一種情況適用：自備 `models.json` 時須包含父代理人使用的 provider 與 model。
