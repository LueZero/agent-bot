# 模型容量與用量

Runner 的模型選擇與容量由配置、SDK 及模型伺服器載入值共同決定。模型設定操作見 [AGENT.md](../AGENT.md#模型配置指南)，計算與壓縮細節見 [COMPACTION.md](../COMPACTION.md)。

## 教材對照

[教材第 17 章](https://github.com/alejandrobalderas/claude-code-from-source/blob/a6d5e452a8e0dd925c22c407c84611b1994562eb/book/ch17-performance.md)：教材將效能拆為啟動、context、快取、成本與呈現。本平台先處理有效容量、usage 與重試；模型不溢位並不代表啟動、首字延遲或長對話呈現已達效能目標。

## 有效上限

| 項目 | 行為 |
|---|---|
| 模型來源 | 由 SDK ModelRuntime 載入，有 baseUrl 時在同一 runtime 註冊相容模型 |
| 地端 context | 配置上限與可探測載入值取較小者；未配置使用 32768 |
| 地端 maxTokens | 宣告值與 max(1024, floor(context×0.25)) 取較小者；宣告預設 8192 |
| 載入值探測 | LM Studio state=loaded 的 loaded_context_length，期限 2 秒、快取 30 秒 |
| 壓縮 | 依有效上限計算 reserveTokens 與 keepRecentTokens |
| 子程序 | 使用來源 models.json 或 Runner 產生的本機模型配置 |

system prompt 與工具 schema 的開銷隨 Agent 配置改變；Runner 使用 usage 反推或估算。Pi 1.8 會把 system 與工具更新保存在對話歷史中，計算對話本身的 token 時排除這些條目，不重複計入固定開銷。

## 並行與重試

多個 Session、委派與 subagent 可能共用模型伺服器。平台不依並行數切分各 Session 的 context；模型伺服器的 KV cache、排程及記憶體配置決定可承受的並行負載。

針對 shared context 容量錯誤，Runner 隨機退避 5～20 秒後交給 SDK 的有限重試；SSE 以 model_retry、model_retry_end 回報。單則訊息放不下時，Context Guard 在送出前回 CONTEXT_EXCEEDED；模型回報 overflow 後仍失敗時，回捲有效分支。

## 用量與監控

- 模型 usage 提供 input、output、cacheRead、cacheWrite 與成本欄位。
- done 與 Session stats 提供目前 context 使用量、有效容量及活動統計。
- 壓縮後尚未取得更新模型 usage 時，以摘要與保留訊息估算。
- 模型請求除錯檔及一般事件日誌見[日誌管理](../ARCHITECTURE.md#日誌管理)。

實作：[model-loader.ts](../../container/runner/src/model-loader.ts)、[model-capacity.ts](../../container/runner/src/model-capacity.ts)、[context-guard.ts](../../container/runner/src/context-guard.ts)、[runtime-policy.ts](../../container/runner/src/runtime-policy.ts)。

## 後續改善與驗收

- 建立啟動、首字延遲、工具回合、並行委派、長對話及 cache 命中的可重跑基準。
- 先以相同模型、資料及配置量測，再調整提示或壓縮；不要套用教材其他產品的固定 token／效能數字。
