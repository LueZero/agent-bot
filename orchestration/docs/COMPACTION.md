# Context 與壓縮（Compaction）

本文件說明模型容量、歷史壓縮、超量處理及前台用量。Agent 迴圈見[內部設計](pi-agent-design/05-agent-loop.md)，政策參數見[設定手冊](AGENT.md#集中管理執行政策)。

## 有效 Context：以模型伺服器實際載入值為準

有 `baseUrl` 的模型由 [model-capacity.ts](../container/runner/src/model-capacity.ts) 計算：

```text
宣告 context = agent.json.contextWindow，未設定時 32768
有效 context = min(宣告 context，可探測的伺服器載入值)
有效 maxTokens = min(宣告 maxTokens，max(1024, floor(有效 context × 0.25)))
宣告 maxTokens 未設定時使用 8192
```

provider 為 `lmstudio` 時，Runner 從 baseUrl origin 的 `/api/v0/models/<model>` 讀取 `loaded_context_length`；僅採用 state=loaded 的正整數，探測期限 2 秒、快取 30 秒。探測失敗或其他 provider 使用宣告值。

地端模型每次 prompt 前重新核對有效上限；變動時更新模型、SettingsManager 壓縮設定與自動產生的子程序模型配置。模型尚未載入時無法預知實際值，首輪以配置為準。

system prompt、工具 schema 與對話都占用 context。固定部分的大小隨 Agent、Skills 與工具集合改變，應使用該 Session 的估算或實際 usage。

## 壓縮何時觸發

```text
contextTokens > contextWindow − reserveTokens
```

pi 使用模型摘要取代較早的歷史，依 `firstKeptEntryId` 保留近期訊息。同一次 Agent run 內，工具結果與下一個模型回合之間沒有自動壓縮檢查，因此仍需預留輸出與工具回合空間。

| 方式 | 處理 |
|---|---|
| Threshold | 用量超過門檻時摘要，後續對話使用摘要與近期訊息 |
| Overflow | 模型回報 context overflow 後壓縮並嘗試本輪 |
| Manual | 前台壓縮操作經 Run 與 Session 鎖執行同一套摘要機制 |

手動與自動壓縮都受 `compactionTimeoutMs` 與 Run deadline 約束。這是受管 Runner 的能力；工作區只在 `controls.compact` 允許時提供手動壓縮，獨立 A2A Card 的直聊不提供此操作。未確認停止時維持 `STOP_UNCONFIRMED`，由[對話管理](ARCHITECTURE.md#執行重連與停止)處理。

## 壓縮參數怎麼算

有明確有效 context 時，Runner 依 [runtime-policy.ts](../container/runner/src/runtime-policy.ts) 計算：

```typescript
reserveTokens = contextWindow <= 32768
  ? Math.max(Math.ceil(maxTokens * 1.85), Math.floor(contextWindow * 0.30))
  : Math.ceil(maxTokens * 1.20);
keepRecentTokens = Math.max(4096, Math.floor(contextWindow * 0.10));
```

使用 Session 的有效 maxTokens，而非單一任務的輸出額度。沒有配置 context 的雲端模型使用 SDK 壓縮預設值。壓縮後送入模型的內容為系統提示、摘要及近期訊息。

## 工具輸出與 Context

pi 內建 read、bash 有各自的結果截斷規則；read 可用 offset 接續，bash 完整結果可由其暫存輸出取得。Runner 不對所有自訂工具套用通用截斷，工具作者需控制回傳大小。

上傳與產出檔案可以留在共用儲存，以路徑、摘要及 `link_file` 交付；不需把檔案全文塞進工具結果。檔案流程見[檔案管理](ARCHITECTURE.md#檔案管理)。

## 多對話並行：共用 KV Cache

同一模型伺服器可能同時接收直接對話、平行委派、subagent 及其他應用的請求。平台不依 parallel 切分各 Session 的 context；可並行數量與 KV cache 配額依伺服器實際配置驗證。

Runner 針對 `Context size has been exceeded` 錯誤使用 `withSharedContextBackoff`：

1. 等待隨機 5～20 秒，收到取消即停止等待。
2. 將錯誤標為 shared context capacity exhausted 的 overload，交由 pi 有限重試。
3. 重試次數與退避基數取自 `agents/runtime-policy.json`。
4. 以 `model_retry`／`model_retry_end` 回報；重試用盡才回終止錯誤。

一般 context overflow 仍走摘要與單則訊息保護。容量退避不會擴大模型上限，也不保證伺服器在下一次重試時有空間。

## 單則訊息太長：送出前拒絕、失敗後回捲

[context-guard.ts](../container/runner/src/context-guard.ts) 在模型執行前檢查單則訊息：

```text
單則訊息預算 = 有效 context − 輸出上限 − 系統與工具固定開銷
```

| 階段 | 行為 |
|---|---|
| 送出前估算已超量 | 回 `CONTEXT_EXCEEDED`，不呼叫模型、不將訊息寫入歷史；同步 API 為 HTTP 413 |
| 壓縮後最終仍為 context overflow | 將有效分支回到本輪開始前，保存 `context-overflow-rolled-back` label，後續訊息從該位置接續 |

估算中日韓等全形字約每字 1 token，其餘字元約每 4 字元 1 token。固定開銷優先使用模型 usage 反推值，尚無數據時使用估算；回捲只改變目前有效分支，JSONL 仍保留原始 entries。

## 子代理人（subagent）對主對話 context 的影響

子程序有自己的 Session，父對話接收的是工具結果。長結果仍會占用父對話 context，可指定輸出檔及 file-only 模式：

```json
{
  "agent": "scout",
  "task": "分析指定資料集並將結果存檔",
  "output": "context.md",
  "outputMode": "file-only"
}
```

direct Session 可明確要求背景執行；delegated Session 限前景工作。工具輸出、執行紀錄與正式交付位置見 [SUBAGENT.md](SUBAGENT.md)。

## 壓縮後用量（tokensAfter）怎麼估

壓縮後使用新的摘要與保留訊息估算，不沿用壓縮前的 input usage：

```text
tokensAfter = pi 訊息估算 + 系統提示與工具 schema 開銷
```

Runner 從有效 assistant usage 反推 `toolsAndSysOverhead`；建立或恢復 Session、正常回合與壓縮完成時更新用量。此值用於監控與訊息預算，不作為實際計費結果。

`done.contextInputTokens` 在有摘要而尚無更新回應時使用估算，有更新回應時使用該回應 usage。前台由入口 Session stats 取得已回報資料，包含 `contextBudget`、`activeContextActivity` 與 `lastPromptActivity`。本機即時 Context 只讀已載入且支援唯讀查詢的 Runner；遠端 direct 使用已保存的回報。未取得時不推算佔用百分比，也不為了顯示統計而還原 Session。

工作區的累計用量另計輸入、輸出、快取讀取與快取寫入 Token，不能拿來代替目前 Context 大小。委派子對話的用量依其 Run 紀錄彙整，父對話不自動加總整棵委派樹。資料來源見[架構的用量與 Context 顯示](ARCHITECTURE.md#用量與-context-顯示)。

## SSE 事件

| 事件 | 內容 |
|---|---|
| `compaction_start` | 壓縮開始，reason 為 threshold、overflow 或 manual |
| `compaction_end` | summary、tokensBefore、tokensAfter，或 errorMessage／aborted／willRetry |
| `model_retry` | attempt、maxAttempts、delayMs、message |
| `model_retry_end` | success、attempt、finalError |
| `done` | 最終用量、contextWindow、contextInputTokens；輸出被截斷時帶 truncated |
| `error` | 本輪終止錯誤，例如 CONTEXT_EXCEEDED 或 COMPACTION_TIMEOUT |

前台在壓縮與重試期間顯示進度；只有 done／error 表示本輪結束。`truncated` 提醒輸出達上限或 context 不足，實際原因需對照模型回報及用量。

## 相關檔案

- [model-capacity.ts](../container/runner/src/model-capacity.ts)：有效容量與退避。
- [context-guard.ts](../container/runner/src/context-guard.ts)：單則訊息估算與回捲。
- [session-manager.ts](../container/runner/src/session-manager.ts)：壓縮設定及資源載入。
- [prompt.routes.ts](../container/runner/src/routes/prompt.routes.ts)：壓縮、Run 與 stats。
- [prompt.controller.ts](../container/runner/src/controllers/prompt.controller.ts)：模型、工具及壓縮事件。
