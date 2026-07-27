# Ch.17 — Performance、Context 與成本

教學來源：[ch17-performance.md](../claude-code-from-source/book/ch17-performance.md)

## 本章判定

**部分符合。** Context Window、output reserve、compaction、usage、task mode 與部分 cache token 已可觀察；startup、Prompt Cache、工具結果、search、A2A 與整體成本尚未形成量測閉環。

## 教學原則

- 先量測再優化。
- Startup I/O 與 module load 重疊，fast path 延後不需要的 import。
- Output reserve 依 p99 設定，截斷時再升級。
- Prompt stable prefix 優先，volatile section 放後。
- Tool result 需個別與累積預算。
- Context size 依模型／任務配置。
- cache latch、session date、section memoization 保持 key 穩定。
- Search 可用便宜 pre-filter，長索引允許 partial query。

## 現有設計

- `agent.json` 有 contextWindow/maxTokens/sampling。
- `runtime-policy.ts` 依 task mode 設計 output limit 及 reserved context。
- Session 以實際 provider usage 反推 tools/system overhead。
- automatic/manual compaction 有 threshold、reserve、keep recent。
- SSE/done/stats 回傳 tokens/context usage。
- SessionStore 保存 cache read/write token 與 cost 欄位。
- Tool output 有部分 50KB/200KB 個別限制。
- A2A/Task 有 timeout/retry。

原 `COMPACTION.md` 的完整細節已收斂為本章與 [Ch.05](05-agent-loop.md) 的配置入口。

## 需補強／缺陷

- 不同 Agent 全部使用近似 model/tool defaults，缺依角色的 cost profile。
- Reference coordinator 的 `models.json` 與 `agent.json` context/maxTokens 不一致且未說明。
- AGENTS/Skills 過大，常駐 token 成本高。
- 沒有 stable/volatile prompt section、cache key version 與 cache hit dashboard。
- custom/subagent/A2A tool result 沒有 aggregate budget。
- Session/A2A/WebSocket Map 有些沒有容量 metric。
- 無 startup checkpoint、model first-token、tool latency、compaction latency p95/p99。
- 本地模型 cost 欄位固定 0，不能反映 GPU time/queue/energy。
- Full provider log 會增加 I/O 與敏感資料成本。

## 建議預算層級

| 層級 | 必要上限 |
|---|---|
| Request | input chars、attachments bytes、deadline |
| Turn | max output、tool calls、tool result bytes |
| Session | Context、total tool bytes、active minutes |
| Agent | concurrent sessions、children、GPU queue |
| Tenant | requests、tokens/GPU seconds、storage、external mutations |

所有超限應有 typed reason，而不是默默截斷。

## 驗收

- Dashboard 可看 startup、TTFT、tokens/sec、tool latency、cache、compaction、A2A、queue。
- 每個 Agent 有明確 model/context/cost profile。
- Prompt stable prefix 變更會觸發 CI snapshot 差異。
- 超大 tool/subagent/A2A 結果不會超過 Session budget。
- 以量測證明 fork/MCP/並行等優化值得採用後才上線。
