# Ch.04 — Model API、Streaming 與 Prompt Cache

教學來源：[ch04-api-layer.md](../claude-code-from-source/book/ch04-api-layer.md)

## 本章判定

**部分符合。** 多 Provider、本地 `baseUrl`、SSE、Abort、Usage 與 Compaction 已有設計；Idle Watchdog、模型 fallback、Prompt Cache 穩定性及 API retry 分類尚未形成完整平台能力。

## 教學原則

- Provider client factory 隔離供應商差異。
- System prompt 穩定內容在前、動態內容在後，避免 `2^N` cache 組合。
- Streaming 除 request timeout 外，還需要 reset-on-chunk idle watchdog。
- retry/fallback 應以事件回報，不隱藏等待。
- 內部摘要／分類應走簡化 fast path。
- Output token cap 與 cache header 應在 Session 內保持穩定。

## 現有設計

- `agent.json` 定義 provider、model、baseUrl、apiKey、contextWindow、maxTokens、temperature、topP。
- [`model-loader.ts`](../../container/runner/src/model-loader.ts) 使用 pi AuthStorage/ModelRegistry；自訂 `baseUrl` 時建立相容 OpenAI completion model。
- Runner 提供 `/prompt/stream` SSE 與同步 `/prompt`。
- Prompt 可由 AbortSignal、Runner prompt timeout 與 A2A timeout 中止。
- AgentSession 事件轉換為公開 progress、tool、usage、done/error。
- 完整 provider payload 可用 debug flag 記錄，但可能包含敏感資訊，僅應在受控除錯環境啟用。

## 符合項目

- 多 Provider 與地端模型配置集中於 manifest。
- 串流與非串流呼叫路徑均存在。
- 有 output token task mode 設計及 Context reserve 計算。
- A2A retry 會回報 busy/retry 事件。
- Compaction 使用獨立 watchdog。

## 需補強／缺陷

- 一般 model stream 沒有明確的「每次 chunk 重設」idle watchdog；總 timeout 無法辨識 stalled body。
- 未見 provider/model fallback chain 與錯誤分類後的有限 retry。
- 未顯式管理 Prompt Cache tier、cache key、sticky latch 或 cache hit policy。
- System prompt 由 AGENTS、Skills、Secure/Operational append 組成，但缺穩定／易變區段契約。
- `RUNNER_LOG_FULL_PROVIDER_REQUESTS` 可能保存 Prompt、工具與秘密；缺 redaction、TTL 與 access control。
- startup config 與 per-session config snapshot 不一致。
- 內部 insight/compaction 是否使用便宜模型沒有統一 policy。

## 建議配置

```json
{
  "modelPolicy": {
    "primary": "lmstudio/qwen3.6",
    "fallbacks": [],
    "requestTimeoutMs": 300000,
    "idleChunkTimeoutMs": 30000,
    "maxRetries": 2,
    "stablePromptVersion": "v1"
  }
}
```

實際 schema 應由 Runner 驗證，不應直接接受任意值。Fallback 必須限制 provider、成本、資料落點與能力差異。

## 驗收

- 模擬 HTTP 200 後停止傳 chunk，能在 idle timeout 中止。
- Retry、fallback、cache hit/miss 與 token usage 都能在 SSE／metrics 觀察。
- 同一 Session 的 stable system prefix byte-identical。
- 完整 Provider Request log 預設關閉，開啟時自動遮罩並限期清除。

