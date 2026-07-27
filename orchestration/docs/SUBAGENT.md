# 子代理人

> 本文件保留為 `pi-subagents` 操作參考。設計符合度分別見 [Ch.08 Subagents](pi-agent-design/08-sub-agents.md)、[Ch.09 Fork Agents](pi-agent-design/09-fork-agents.md)、[Ch.10 Coordination](pi-agent-design/10-coordination.md)。

套件版本：`pi-subagents 0.34.0`（以 [`container/runner/package.json`](../container/runner/package.json) 為執行基準）

---

## 它是什麼

**子代理人**讓父代理人在同一個容器內 spawn 出一個獨立的子 `pi` CLI 進程，委派聚焦型任務，再把結果拿回來。

這和 `delegate_agent`（跨容器 HTTP RPC）是不同機制：

| | `subagent` | `delegate_agent` |
|---|---|---|
| 通訊方式 | 容器內 spawn 子進程 | 跨容器 HTTP |
| 適合 | 角色分工（規劃、偵察、審查）| 跨專業域（委派 specialist-a、specialist-b）|
| Session 可見度 | Orchestrator 不可見 | 可見 |

---

## 如何啟用（已完成）

官方 `pi install npm:pi-subagents` 是給 pi CLI 使用者用的。嵌入的是 pi **SDK**，安裝等效做法：

1. `runner/package.json` 鎖定 `"pi-subagents": "0.34.0"` ✅
2. `session-manager.ts` 用 `additionalExtensionPaths` 在每次建立 session 時動態載入 ✅
3. `agent.json` 的 `tools` 陣列加入 `"subagent"` ✅
4. `entrypoint.sh` 設定 `PI_CODING_AGENT_DIR` ✅
5. `agents/<coordinator-id>/models.json` 提供子進程解析 baseUrl ✅

不需要任何額外配置，`pi-subagents` 開箱即用。

---

## 定義自訂子代理人

在 `agents/<id>/agents/<name>.md` 建立 Markdown 檔案。容器啟動後自動探索 `/agent-config/agents/`。

### Frontmatter 範例

```yaml
---
name: scout
description: 快速偵察 /workspace 的現況與結構
tools: read, grep, find, ls, bash
systemPromptMode: replace
inheritProjectContext: true
inheritSkills: false
defaultContext: fresh
completionGuard: false
---
```

### 常用欄位

| 欄位 | 說明 |
|---|---|
| `name` | 呼叫名稱，如 `subagent({ agent: "scout" })` |
| `description` | 越具體越好，父 AI 靠此決定何時選它 |
| `tools` | 逗號分隔字串；**省略 = 繼承全套工具**，空值 = 無工具 |
| `model` | 省略時繼承父 Pi 當前模型；顯式設定可用任意 `provider/model` 字串 |
| `fallbackModels` | 逗號分隔備援模型，provider 失敗時依序嘗試 |
| `thinking` | 思維強度（`off`/`low`/`medium`/`high`/`xhigh`），加在模型名稱後如 `:high` |
| `systemPromptMode` | `replace`（只用本檔）或 `append`（追加到 pi 基礎提示後）|
| `inheritProjectContext` | `true` 保留 AGENTS.md / CLAUDE.md 等專案指令；預設 `false` |
| `inheritSkills` | `true` 繼承父 session 的 skills catalog |
| `skills` | 直接注入指定 skills（不受 `inheritSkills` 影響）|
| `defaultContext` | `fresh`（全新空白）或 `fork`（從父 session 目前 leaf 真實 branch）|
| `output` | 預設輸出檔路徑（如 `context.md`），每次執行自動寫入 |
| `defaultProgress` | `true` 維護 `progress.md` 追蹤執行進度 |
| `completionGuard` | 純讀取/諮詢型代理人設 `false`；有 `bash` 的驗證型也設 `false` |
| `maxSubagentDepth` | 限制此代理人的子代理人最大巢狀深度（只能比繼承值更嚴格）|

### 系統提示

寫在 `---` 之後的 Markdown 正文：

```markdown
---
name: planner
description: 任務規劃師，將需求拆解成子任務清單
tools: read
systemPromptMode: replace
defaultContext: fork
---

你是平台的任務規劃師。根據對話上下文，輸出結構化執行計畫。
```

---

## 內建子代理人（套件提供，不需定義）

| 名稱 | 用途 |
|---|---|
| `scout` | 快速掃描程式碼、回傳入口點、資料流、風險 |
| `planner` | 根據現有 context 輸出具體實作計畫（不修改程式碼）|
| `worker` | 執行實作工作，修改檔案、驗證結果 |
| `reviewer` | 程式碼審查，對照任務/計畫，找問題、邊界條件、簡化機會 |
| `oracle` | 挑戰假設、提第二意見，不修改檔案 |
| `context-builder` | 比 scout 更深的 context 蒐集，產出 context.md + meta-prompt.md |
| `delegate` | 輕量通用委派，行為接近父 session |

---

## 呼叫方式（工具參數）

```jsonc
// 單一代理人（前景，同步等待結果）→ 前台 SESSION_BUSY 直到完成
{ "agent": "scout", "task": "偵察 /workspace 現況" }

// 背景執行（非同步，立即回傳 runId）→ 前台可繼續傳訊息
{ "agent": "scout", "task": "全面掃描", "async": true }

// fork context（子代理人從父 session 目前狀態 branch）
{ "agent": "planner", "task": "規劃修改計畫", "context": "fork" }

// 平行執行（預設前景，加 "async": true 可背景）
{ "tasks": [
    { "agent": "reviewer", "task": "檢查正確性" },
    { "agent": "reviewer", "task": "檢查測試覆蓋" }
  ]
}

// 鏈式執行（預設前景）
{ "chain": [
    { "agent": "scout", "task": "偵察現況", "as": "ctx" },
    { "agent": "planner", "task": "規劃：{outputs.ctx}" }
  ]
}

// 鏈式背景執行（async: true 放在最外層）→ 前台可繼續傳訊息
{ "chain": [
    { "agent": "scout", "task": "偵察現況", "as": "ctx" },
    { "agent": "planner", "task": "規劃：{outputs.ctx}" }
  ],
  "async": true
}

// 長輸出存檔（父 session 只收到路徑，不消耗大量 context）
{ "agent": "scout", "task": "完整偵察", "output": "context.md", "outputMode": "file-only" }
```
```

---

## 背景執行（前台可繼續傳訊息）

**前景 vs 背景的差異：**

| | 前景（預設） | 背景（`async: true`）|
|---|---|---|
| parent turn 結束 | 等 subagent 跑完才結束 | 立刻結束（回傳 runId）|
| 前台能否傳訊息 | ❌ SESSION_BUSY | ✅ 可以正常傳 |
| 適合 | 需要立即拿到結果 | 長時間偵察、平行任務 |

**觸發背景執行（明確說 async）：**
```
請在背景偵察 /workspace（用 async 模式）
```
```
請在背景執行一個 reviewer 檢查這次的改動（async: true）
```

背景啟動後 agent 立刻結束 turn 並回傳 runId，**前台就可以繼續傳訊息了**。

**查詢背景任務狀態：**
```
顯示目前背景執行的 subagent 狀態
```

agent 呼叫 `subagent({ action: "status" })`，顯示所有 runId、進度、已用 token。

**⚠️ 完成通知限制：** 背景 subagent 完成時，`subagent:async-complete` 事件只有在你**下一次傳訊息**時才能透過 SSE 回傳。前台沒有主動推送；若需要知道是否完成，請主動詢問狀態。

**測試背景執行步驟：**

1. 傳訊息：`請在背景偵察 /workspace，用 async 模式，只看根目錄結構就好`
2. agent 回應 `runId: xxx` 後 turn 立刻結束（幾秒內）
3. **立刻再傳訊息**（例如「你好」）→ 不應出現 SESSION_BUSY，代表背景模式成功
4. 之後任意時間傳：`顯示目前背景 subagent 狀態` → agent 回報進度或完成

---

## 壓縮機制與子代理人

每個子代理人在自己獨立的子進程中執行，有各自的 session 檔案和壓縮邏輯，**不影響父 session 的壓縮機制**。

**子代理人 session 不需要管理壓縮：** 子代理人每次執行都是短暫的任務型進程，跑完就結束，session 檔案留著備查（可用 artifacts 查看）。這些 session 不會無限增長，不需要手動壓縮，也不應該對它們觸發壓縮。

**父 session context 增長是正常現象：** 每次呼叫子代理人，回傳的輸出會以 tool result 加入父 session。多次使用 subagent 後，父 session 的 context fill 會持續增長，這是預期行為。父 session 的壓縮機制會在 context 接近上限時正常觸發，壓縮摘要歷史對話（包含過去的子代理人輸出）。

**控制父 session 增長速度：** 使用 `output: "report.md"` 搭配 `outputMode: "file-only"` 讓子代理人把長輸出存檔，父 session 只收到檔案路徑（幾十個 token）而非完整內容。

```jsonc
// 長輸出存檔，父 session context 不膨脹
{ "agent": "scout", "task": "完整偵察所有檔案", "output": "context.md", "outputMode": "file-only" }
```

---

## 查看 artifacts

容器外直接看檔案：
```
orchestration/data/sessions/agents/<coordinator-id>/<sessionId>/subagent-artifacts/
  <runId>_scout_0_input.md    ← 傳入子代理人的完整 context
  <runId>_scout_0_output.md   ← 子代理人回傳的完整輸出
  <runId>_scout_0_meta.json   ← timing、token 用量、exitCode、model
```

---

## SESSION 管理

每個 session 使用獨立子目錄，所有相關產物均在其中：

```
data/sessions/agents/<agentId>/<sessionId>/
  <sessionId>.jsonl           ← 主 session 對話歷史
  <sessionId>.meta.json       ← userId 等中繼資料
  subagent-artifacts/         ← 子代理人輸入/輸出/meta
  <runId>/                    ← fork context 子 session 檔案
```

**刪除方式：** 前台呼叫 `DELETE /api/sessions/:id`，runner 遞迴刪除整個 `<sessionId>/` 目錄，一次清除所有相關產物（包含 subagent-artifacts）。

**async run 暫存目錄** (`<tmpdir>/pi-subagents-xxx/async-subagent-runs/`) 不在 SESSIONS_DIR 管轄範圍內，由 pi-subagents 在每次啟動時自動清除 24 小時以上的舊記錄。

---

## models.json

子代理人子進程需要從 `$PI_CODING_AGENT_DIR/models.json` 讀取 provider 的 `baseUrl`。應在啟用 subagent 的 coordinator profile 中提供 `models.json` endpoint。

其他容器若需要子代理人功能，同樣在對應目錄建立 `models.json`。
