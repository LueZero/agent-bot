# 對話洞察與排行榜

對話洞察以模型整理可取得的對話，產生摘要、原始提問、建議問法與問答模式。啟用 PostgreSQL 配置後，由 Orchestrator 註冊分析與排行榜路由。

## 分析流程

```mermaid
flowchart LR
    W["Web：分析對話"] --> R["入口驗證 Session 所有權"]
    R --> C["取得同 sessionId 的記錄<br/>讀取可用 transcript"]
    C --> M["本機 Runner 臨時 Session<br/>片段分析後整合"]
    M --> D[("PostgreSQL<br/>session_insight")]
    D --> S["SSE 回傳結果"]
    S --> W
    W -->|設定公開狀態| D
```

1. `POST /api/sessions/:id/analyze` 驗證使用者與 Session。
2. `getAllBySessionId(sessionId)` 取得同 ID 的記錄。使用本機 Runner 或入口 A2A transcript 讀取訊息。
3. 選擇可用的本機 Agent endpoint，建立臨時分析 Session；沒有本機 endpoint 時回 503。
4. 對可讀片段依序分析，再結合用量資訊產生整合結果。
5. 寫入 `session_insight`，以 SSE 回傳；finally 嘗試刪除臨時 Session，清理失敗記錄 warning。

## 分析範圍

| 記錄 | 訊息來源 |
|---|---|
| 有 agentEndpoint | Runner 的 Session messages API |
| 有 managed A2A binding | 入口保存的 A2A transcript |
| 只有遠端 Card URL | 沒有可讀 transcript 時略過 |

查詢使用相同 sessionId 的記錄，**不遞迴展開不同 ID 的委派 child**。`isPartial` 只表示本次查得的記錄中，有部分 transcript 無法讀取；它不是整棵委派樹完整性的判定。

逐字稿保留 user／assistant 的文字區塊，user 每則最多 4000 字元、assistant 最多 1500 字元；工具呼叫與工具結果區塊不送入分析。文字本身仍可能含使用者資料，公開前由使用者檢查內容。

## 結果與公開狀態

整合結果包含 title、summary、userPrompts、suggestedPrompts、qaPatterns、tags、agentsInvolved，以及來源記錄的輪次與 token 統計。

| 狀態 | 顯示方式 |
|---|---|
| draft | 分析建立後的草稿 |
| public | 列入排行榜，可由使用者透過 API 取得 |
| private | 不列入排行榜，僅擁有者可取得 |

重新分析以 session_id upsert；已公開的記錄維持 public。擁有者可用 publish API 切換 public／private。

## 計分與排序

```text
score = a2aCount × 5 + turnCount
```

`turnCount` 是本次查得記錄的加總；`a2aCount` 目前取記錄數減一。排行榜依 score、helpful_votes、created_at 降冪排序。helpful 投票 API 將計數加一，未保存逐使用者投票紀錄。

## API

| 方法 | 路徑 | 用途 |
|---|---|---|
| POST | /api/sessions/:id/analyze | 觸發分析，SSE 回傳進度與結果 |
| GET | /api/sessions/:id/analyze | 讀取已存在的洞察，私人內容限擁有者 |
| POST | /api/sessions/:id/analyze/publish | 設定 public／private |
| GET | /api/leaderboard | 查詢公開內容，支援 agentId、tag、limit、page |
| POST | /api/leaderboard/:id/vote | helpful 計數加一 |

SSE 事件為 progress、result 或 error；前台使用 fetch 帶入 Authorization 讀取串流。API 仍經平台認證。

## 實作位置

- [insights.ts](../src/routes/insights.ts)：所有權、分析入口與 SSE。
- [insight-analyzer.ts](../src/services/insight-analyzer.ts)：逐字稿、臨時 Session 與模型分析。
- [insight-store.ts](../src/services/insight-store.ts)：資料庫、公開狀態、分數與投票。

Agent Bot 聊天工具列的「分析對話」開啟工作區對話框，在同一視窗顯示進度、結果與錯誤。關閉後可重開正在執行的分析，結果與公開操作固定使用原分析 Session ID；重新分析由視窗內觸發。排行榜頁讀取公開資料。
