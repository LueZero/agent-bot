# Ch.16 — Remote、A2A 與 Cloud Execution

教學來源：[ch16-remote.md](../claude-code-from-source/book/ch16-remote.md)

## 本章判定

**部分符合，但安全閉環不足。** 已有 persistent WebSocket/SSE read path、HTTP write path、A2A local/remote routing、timeout/retry/abort；身分、重放、Runner 暴露與 secret 邊界仍有 P0/P1。

## 教學原則

- 高頻 read stream 與低頻 write RPC 分離，獨立失敗／恢復。
- 去重集合必須有容量上限。
- permanent/transient/ambiguous failure 使用不同重連策略。
- 對抗性容器中 secrets 應縮短落地與存活時間。
- Transport 與 core agent loop 解耦。
- Session reconnect、token epoch、echo dedup 要有明確契約。

## 現有遠端拓樸

```text
Client
  ├─ HTTP write → Orchestrator
  └─ WebSocket/SSE read ← Orchestrator
                         │
                         ├─ local A2A → Runner
                         └─ remote A2A → remote Orchestrator/Runner
```

現有能力：

- WebSocket ping/pong 與 connection map。
- Runner SSE prompt/compact stream。
- A2A sync/stream、busy backoff、overall timeout、AbortSignal。
- Local/remote Agent registry。
- `callId`、`traceId`、async result TTL。
- A2A shared secret header。

配置落點：[`src/orchestrator/a2a-router.ts`](../../src/orchestrator/a2a-router.ts)、[`src/routes/a2a.ts`](../../src/routes/a2a.ts)、[`container/runner/src/tools/delegate.ts`](../../container/runner/src/tools/delegate.ts)。

## P0/P1 缺陷

- Compose 對主機發布每個 Runner port，而 Runner 沒有 auth middleware。
- A2A shared secret 是整個 node 的 bearer secret；無 issuer/audience/user/session scope。
- 缺 nonce、timestamp、request digest 與 bounded replay cache。
- `X-Forwarded-User` 類資訊若未簽章可被偽造。
- Runner 掛載 pi auth 並把多個 secret 放在環境；built-in bash 可讀取。
- WebSocket reconnect 無 resume cursor／event sequence，可能遺失或重複。
- async results 在 process memory，重啟遺失。
- prompt preview/完整 provider log 可能複製敏感內容。
- remote attachment path 必須在接收端重新驗證 ownership，不能信任呼叫端 resolved path。

## 目標遠端協定

- Runner 不發布 host port，只在 internal network。
- Orchestrator → Runner 使用短效簽章 JWT/mTLS。
- Claim 包含 issuer、audience、agent、user、session、request、expiry、nonce。
- Body digest 與 claim 綁定；接收端使用 bounded replay cache。
- SSE/WebSocket event 具 `streamId + sequence`，支援 snapshot/resume。
- Background result 持久化，transport 只傳 reference。
- Secret 由 broker 取得短效 scope token，不以整個 auth directory 掛載。

## 驗收

- 未驗證、過期、錯誤 audience、重放、body 竄改全部拒絕。
- Runner 從外部網路不可達。
- 網路中斷重連後事件 exactly-once 呈現，副作用至少做到 idempotent。
- remote abort 能終止 target work 並留下最終狀態。
- 任一 Agent 無法讀取不屬於它的長效憑證。

