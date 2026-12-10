# 子代理人

`subagent` 在同一個 Runner 容器內啟動獨立 pi CLI 子程序，處理聚焦任務；跨容器或跨主機的專業分工使用 `delegate_agent`／`delegate_parallel`。內部機制見[子代理人與委派](pi-agent-design/08-sub-agents.md)。

## 如何啟用

1. 在 agent.json.tools 加入 subagent。
2. 按需建立 `agents/<id>/agents/<name>.md` 定義角色。
3. 新 Session 載入工具。若所需插件不存在或載入失敗，Session 建立回報錯誤。

插件版本依 [Runner package.json](../container/runner/package.json) 的 pi-subagents 設定；平台包裝位於 [managed-subagent.ts](../container/runner/src/tools/managed-subagent.ts)。

## 平台限制

| 呼叫 | direct Session | delegated Session |
|---|---|---|
| 前景 single／parallel | 可用 | 可用 |
| 前景 chain | 可用 | 拒絕 |
| 明確 async、schedule 或管理動作 | 由插件管理獨立生命週期 | 拒絕 |
| share | 依插件處理 | 固定 false |
| clarify | 依插件處理 | 固定 false |

受管前景呼叫使用父 Run 剩餘期限，取消訊號傳給子程序；single／parallel 的一批任務數含 count 重複次數，限制為 delegation.maxParallel。前景固定 artifacts:false，子程序 Session 存在父 Session 的執行資料區。

巢狀深度受 PI_SUBAGENT_MAX_DEPTH 限制，最高 1。delegated 的工具須有 subagent 配置，且 allowSubagentWhenDelegated 不為 false。背景工作獨立於互動 Run，前台沒有主動推送完成通知，查詢由 subagent 的 status 動作處理。

## 定義自訂子代理人

```markdown
---
name: reviewer
description: 檢查指定變更的正確性與測試覆蓋。
tools: read, grep
systemPromptMode: replace
defaultContext: fresh
---

根據提供的任務與檔案，回報可驗證的問題及建議。
```

| 欄位 | 用途 |
|---|---|
| name、description | 呼叫名稱與選用條件 |
| tools | 逗號分隔的工具名稱字串 |
| model、thinking | 模型與思考強度；模型須可由子程序解析 |
| systemPromptMode | replace 或 append |
| defaultContext | fresh 或 fork，由插件決定子程序的初始對話 |
| inheritProjectContext、inheritSkills、skills | 專案指令與技能的繼承配置 |
| output、defaultProgress | 插件輸出與進度配置 |
| maxSubagentDepth | 進一步限制深度 |

插件提供 scout、planner、reviewer 等通用角色；同名的自訂定義優先。

## 呼叫方式（工具參數）

前景單一任務：

```json
{ "agent": "reviewer", "task": "檢查本次指定的變更" }
```

前景平行任務：

```json
{ "tasks": [
  { "agent": "reviewer", "task": "檢查正確性" },
  { "agent": "reviewer", "task": "檢查測試覆蓋" }
] }
```

長結果存檔：

```json
{ "agent": "scout", "task": "整理指定資料集", "output": "context.md", "outputMode": "file-only" }
```

direct 明確要求的背景任務：

```json
{ "agent": "scout", "task": "分析指定資料集", "async": true }
```

## 紀錄與 artifacts

| 資料 | 位置 |
|---|---|
| 受管前景子 Session | /sessions/<sessionId>/subagent-runs/<runId>/ |
| 插件 context cwd、進度及背景 artifacts | /sessions/<sessionId>/subagent-state/ |
| 子程序預設工作 cwd | Runtime 使用者根目錄 /agent-data/<userId> |
| 正式交付 | 使用者根目錄內任務指定的完成檔案，交回父 Agent 後以 link_file 提供連結 |

插件的 artifacts 是執行資料；正式交付仍需明確寫入使用者檔案樹。刪除 Session 清理該 Session 的本機執行目錄，使用者檔案依[檔案管理](ARCHITECTURE.md#檔案管理)保留。

插件也可能使用系統暫存目錄管理背景程序，其清理依插件生命週期。背景工作不視為隨父 Run 結束而完成。

`pi-subagents` 有回報前景 `totalChildUsage` 時，Runner 將已知的 Token 與總費用寫入 Pi SDK 的工具結果 `usage`，並在父 Prompt Run 計一次。不猜個別模型、Provider 或費用細項；沒回報、背景或管理操作不入帳。A2A 委派仍由自己的 Run 統計，不算進父 Run 的模型用量；上述用量也不代表父對話的 Context 佔用量。

## models.json

子程序從 PI_CODING_AGENT_DIR 的 models.json 解析模型，並使用該目錄的 Agent 指令與資源。

| 配置 | 行為 |
|---|---|
| Agent 配置來源已有 models.json | 使用該來源，內容由配置者維護 |
| 地端模型沒有 models.json | Runner 在本機暫存執行區產生模型配置與 pi-child 包裝程式，採父 Session 的有效上限 |
| 已指定 PI_SUBAGENT_PI_BINARY | 使用管理者提供的啟動方式；取代預設 CLI 時，管理者也必須傳入 `--no-mcp` |
| 雲端模型 | 使用 SDK 與配置來源可解析的模型 |

本機 overlay 可由 PI_SUBAGENT_CHILD_AGENT_DIR 指定；以來源資源連結及產生的模型檔提供子程序使用，與 NAS 使用者檔案樹分開。env:VAR 金鑰以環境變數參照寫入配置。預設容器的 `pi` 啟動器傳入 `--no-mcp`，避免 CLI 在使用者 cwd 自行探索 MCP。實作見 [model-loader.ts](../container/runner/src/model-loader.ts) 與 [pi 啟動器](../container/runner/bin/pi)。

## 壓縮機制與子代理人

子程序維持自己的對話；結果作為工具回應進入父 Session，長結果仍會占用父 context。可使用 file-only 回傳結果路徑，並控制實際讀回的內容。容量與壓縮見 [COMPACTION.md](COMPACTION.md#子代理人subagent對主對話-context-的影響)。
