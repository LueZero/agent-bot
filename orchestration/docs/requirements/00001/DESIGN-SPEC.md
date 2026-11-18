# 需求 00001 設計規格書

> 版本：2026-06-12 rev.2  
> 範圍：`pi/orchestration`（含 `container/runner`）+ `pi/web`（前台相關部分）

---

## 需求 1：本機每個代理人直接訪問

> 前台點擊預設代理人訪問，SESSION 是獨立創建並依據使用者

### 設計

#### Session 建立

`POST /api/sessions { agentId: "default" }` → `src/routes/sessions.ts`

1. `SessionStore.create({ userId, agentId, agentEndpoint })` 生成 `sessionId`（nanoid 16 碼）
2. 將 `agentEndpoint`（如 `http://localhost:8001`）寫入 SessionRecord
3. `POST runner:8001/sessions { sessionId, userId }` — runner 建立 JSONL 對話檔與 `/workspace/<userId>/agent-config` 使用者 Agent 目錄

#### userId 隔離

Runner 側（`container/runner/src/session-manager.ts`）：

```typescript
function userAgentDir(userId: string): string {
  const safe = userId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'anonymous';
  return path.join(WORKSPACE_BASE, safe, 'agent-config');
}
```

此目錄同時作為 Pi SDK 的 `cwd` 與 `agentDir`。`AGENT_DIR` 的第一層內容以
symlink 呈現，Docker 將正式來源掛載為可寫；因此 Skill 以相對路徑修改既有
來源連結時會回寫共享的 `agents/<id>`。`output/`、`files/`、`temp/` 及其他
使用者產出則真正位於這個使用者目錄。Runner 會在 system prompt 每輪注入
已驗證 userId、完整 cwd 與相對路徑基準，避免本地模型在 compact 後遺忘。

`read_shared_file` 工具（`container/runner/src/tools/read-shared-file.ts`）以 userId 限定存取範圍，並只接受訊息或 `[委派附件]` 已提供的確切路徑；平台不提供共享目錄列舉工具：

```typescript
const userSharedDir = path.resolve(path.join(SHARED_DIR, safe));
// read_shared_file：沙盒拒絕路徑超出 /shared/<userId>/
if (!absPath.startsWith(userSharedDir + path.sep) && absPath !== userSharedDir) {
  return { error: '無存取權限：路徑超出允許範圍。' };
}
// SHARED_DIR = /shared，對應 Pi 的 data/workspace/uploads/<userId>/
```

`link_workspace_file` 工具（`container/runner/src/tools/link-workspace-file.ts`）只連結已存在的 workspace 檔案，其 workspace 沙盒使用 `path.sep` 尾端檢查：

```typescript
// 正確：加上 path.sep 防止 /workspace/userId123extra/ 繞過
if (!absPath.startsWith(path.resolve(userWsDir) + path.sep) && absPath !== path.resolve(userWsDir)) {
  return { error: '錯誤：路徑超出 workspace 範圍。' };
}
```

每位使用者自行建立的 workspace 產物和上傳檔案依 userId 分流；但 Agent
來源 symlink 是刻意的共享例外，會連到同一份可寫 `agents/<id>`，因此不構成
完整 filesystem 隔離。system prompt 會固定目前 userId/cwd，但真正的跨使用者
限制仍須由工具 containment 與後續 OS／容器 policy 強制。

Runner 註冊 `write_workspace_file` 作為通用後備產檔工具，但不注入固定產出目錄或工具操作 system prompt。代理人先依使用者要求、skill、`AGENTS.md` 或專案規範決定是否產檔及確切位置，再把該 workspace 相對路徑傳給工具。工具預設 `overwrite: false`，拒絕絕對路徑與 parent traversal，也不得為了下載而搬移或複製既有成果。`link_workspace_file` 只為同一路徑的既有檔案產生 `file-card`。工具 schema、label、描述與結果訊息均使用英文；領域特有規則由各代理人自行補充。前端直接從訊息歷史還原檔案卡，圖片卡預設載入預覽；前台不猜測容器實體路徑，也不依賴額外 SSE 事件或 localStorage 副本。Markdown renderer 依 session／agent memoize，避免使用者輸入或串流更新時讓既有檔案卡反覆掛載。

#### 後續訊息路由

所有發訊息請求查 `sessionStore.get(id).agentEndpoint`，代理到對應 runner。

---

## 需求 2：委派代理人（本機 / 跨主機）

> 前台點擊預設呼叫委派專業程式代理人，SESSION 依據當前選取代理人創建傳遞給委派代理人去創建，並且每次訪問都會帶這組

### 設計

#### 工具呼叫端（runner → orchestrator）

`container/runner/src/tools/delegate.ts` — `makeDelegateAgentTool(fromSessionId)`:

```typescript
POST ${ORCHESTRATOR_URL}/a2a/call {
  fromAgentId: AGENT_ID,
  fromSessionId,            // ← closure 注入，每個 session 有自己的 fromSessionId
  toAgentId: p.toAgentId,
  prompt: p.prompt,
  shareFileIds: p.shareFileIds,
}
```

#### delegate_agent 動態代理人列表（`container/runner/src/tools/delegate.ts`）

Runner 啟動時向 orchestrator 的 `/a2a/agents` 查詢可被委派的代理人列表：

```typescript
// 啟動時執行
const agentsResp = await fetch(`${ORCHESTRATOR_URL}/a2a/agents`, ...);
availableAgents = list.filter(a => a.id !== AGENT_ID);
// 工具 description 動態包含：[目前可委派代理人： coder (...)  remote-agent (...)]
```

AI 看到的 description 是實際已註冊的代理人，不會猜測或呼叫不存在的 agent。

#### 委派交接協議與 `delegate_status`（`container/runner/src/tools/delegate.ts`）

Runner 對所有代理人自動注入 `delegate_status`。`delegate_agent` 對任何目標送出 A2A 請求前，使用 `buildDelegationPrompt()` 在原始任務後附加本次委派交接協議；不修改目標代理人的 system prompt、`AGENTS.md` 或 skill，也不需要前端介入。

`delegate_status` 回報欄位如下：

```typescript
{
  status: 'success' | 'needs_confirmation',
  summary: string,
  remaining?: string,
}
```

Runner 只從成功的 `tool_end.details.delegateStatus` 接受已執行、已正規化的第一個有效狀態，處理規則如下：

- `success`：將結果與結構化狀態回傳 Main，不建立續派鎖。
- `needs_confirmation`：必須提供 `remaining`，將狀態寫入目前 Main session 的回合鎖並回傳 `requiresMainDecision: true`；Main 本回合再次呼叫 `delegate_agent` 時會被拒絕。
- 有效的 `delegate_status` 工具結果回傳 `terminate: true`，由 Pi SDK 在該工具批次後結束委派，不再要求模型產生下一回合；無效參數不帶終止旗標，允許代理人修正一次。
- 未呼叫 `delegate_status`：合成 `needs_confirmation`，不使用自然語言內容猜測完成度；若目標 Runner 明確回傳政策型 `paused + continuation`，保留停止原因與同 Session 接續指示。
- `delegate_status` 執行失敗，或其後仍有其他工具呼叫：視為未完成最終交接，禁止本回合續派。
- 傳輸邊界仍接受舊版 `completed`／`partial`／`blocked` 與 `canProceedNext`，正規化為新狀態以支援滾動升級及舊 Session；新工具 schema 僅公開兩種新狀態。
- 每次使用者對 Main 發起新的 prompt 時，`beginDelegationTurn(sessionId)` 會清除上一回合的續派鎖，讓 Main 依使用者的新決定繼續處理。
- A2A 沿用 `fromSessionId`；政策暫停後再次委派同一代理人時，目標端會載入既有 Session 歷史，而不是從頭開始。

此機制只負責 A2A 交接與 Main 的續派控制；不建立委派代理人到前端的額外詢問通道。

#### 委派後 SESSION 顯示與路由（`src/routes/sessions.ts` + `src/routes/messages.ts`）

委派完成後，A2ARouter 在 SessionStore 為目標 agentId 建立**獨立 SessionRecord**（相同 sessionId，不同 agentId）：

```typescript
// A2ARouter._callLocal / callStream
if (!sessionStore.getByAgent(sessionId, req.toAgentId)) {
  sessionStore.create({ sessionId, userId, agentId: req.toAgentId, agentEndpoint });
}
// SessionStore 內有兩筆記錄：
// { sessionId: "A", agentId: "default", agentEndpoint: "8001" }  ← 主記錄
// { sessionId: "A", agentId: "coder",   agentEndpoint: "8002" }  ← 委派建立

// GET /api/sessions?agentId=coder 的 filter 邏輯（直接匹配，無需 participants）：
.filter(r => !agentIdFilter || r.agentId === agentIdFilter)
```

前台發訊息帶入 `agentId` 就能路由到正確的 runner：

```typescript
// POST /api/messages/send { sessionId, message, agentId: "coder" }
// orchestrator 用 sessionStore.getByAgent(sessionId, "coder") 取得 coder 記錄
// 取其 agentEndpoint → 打 coder runner、結果加上 agentId="coder"
// 找不到 → fallback 到 session.agentEndpoint（主記錄）
```

#### 路由判斷（`src/orchestrator/a2a-router.ts`）

```typescript
async call(req: A2ARequest): Promise<A2AResult> {
  const localAgent = this.agentRegistry.get(req.toAgentId);

  if (localAgent?.endpoint) {
    return this._callLocal(callId, req, result, localAgent.endpoint);
    // 適用：本機 runner（coder:8002）、跨主機委派（remote-agent/agent.json 同時有 endpoint + remoteOrchestrator）
  } else {
    return this._callRemote(callId, req, result);
    // 適用：廣播 REMOTE_ORCHESTRATORS，目標在另一個節點上
  }
}
```

> **為何跨主機委派也走 `_callLocal`？**  
> `agents/remote-agent/agent.json` 同時有兩個欄位：
> - `remoteOrchestrator`：Pi 建立跨主機 session 時用
> - `endpoint`：remote-agent-runner 的直接 URL（如 `http://remote-agent-host:8011`）
>
> A2ARouter 看到 `endpoint` 就直接打 runner，runner 以 auto-restore 機制接收，不需繞回 遠端站點 Orchestrator。

#### _callLocal：共用 sessionId（`src/orchestrator/a2a-router.ts`）

```typescript
const sessionId = req.fromSessionId;   // 目標 runner 使用與主 session 相同的 ID
const realUserId = sessionStore?.get(req.fromSessionId)?.userId ?? `a2a:${req.fromAgentId}`;
// ↑ 真實 userId，確保 /shared/<userId>/ 路徑正確（B3 修復）

// 1. 在目標 runner 建立/接續 session
POST agentEndpoint/sessions { sessionId, userId: realUserId }
// runner 若已有此 ID → 回傳 existing（續上歷史），若無 → 建立新 JSONL

// 2. 為委派代理人建立獨立 SessionRecord
//    无需 addParticipant，直接建立完整記錄
//    key = `${sessionId}:${toAgentId}`
if (!sessionStore.getByAgent(sessionId, toAgentId)) {
  sessionStore.create({ sessionId, userId, agentId: toAgentId, agentEndpoint })
}

// 3. 發 prompt（同步等待）
POST agentEndpoint/sessions/:id/prompt { message, attachments: resolvedAttachments }

// 4. 完成後不刪除 session（共用 sessionId，保留完整委派歷史）
```

#### 同步 /prompt 端點的完整事件日誌（`container/runner/src/index.ts` — POST /sessions/:id/prompt）

`_callLocal` 走同步 `POST /sessions/:id/prompt` 端點。原本只訂閱 `text_delta`，沒有 logging 也沒有 `usage`，導致委派代理人日誌靜默（`coder.log` 只有 `session:create`），且 `delegate:done` 顯示 `in=- out=- cost=-`。

修復後與 `/prompt/stream` 使用相同的 `session.subscribe()` 完整事件處理：

```typescript
// POST /sessions/:sessionId/prompt (A2A 同步端點)
// stream 與 sync 共用 handleEvent()（container/runner/src/index.ts）
// send 參數選填：stream 傳入 SSE send，sync 不傳（只做 logging）
const unsubscribe = entry.session.subscribe((event: AgentSessionEvent) => {
  handleEvent(event, sessionId, turnIdx, toolNames, usageRef);  // 無 send
});

// 回傳 usage 供 A2ARouter delegate:done 日誌使用
res.json({ result: textParts.join(''), usage: usageRef.v });
```

coder.log 現在會完整記錄：`turn:start` → `tool:start/end` → `agent:end`，`delegate:done` 也能顯示正確的 token 用量。

#### _callRemote：跨主機廣播（`src/orchestrator/a2a-router.ts`）

```typescript
// 跨主機委派：目標代理人在另一台機器，經由 REMOTE_ORCHESTRATORS 廣播
for (const baseUrl of REMOTE_ORCHESTRATORS) {
  const resp = await fetch(`${baseUrl}/a2a/call`, { ...req, waitForResult: true });
  if (resp.ok) {
    Object.assign(result, await resp.json());

    // 委派成功後同樣建立獨立 SessionRecord（包含 remoteOrchestrator）
    // 前台 ?agentId=coder 會找到此記錄，路由訊息時也能用 getByAgent
    if (!sessionStore.getByAgent(sessionId, toAgentId)) {
      sessionStore.create({
        sessionId, userId,
        agentId: toAgentId,
        remoteOrchestrator: agentDef?.remoteOrchestrator ?? baseUrl,
        // 無 agentEndpoint：訊息由 Pi proxy 到 remoteOrchestrator，對方再打 runner
      })
    }
    return result;
  }
}
```

#### callStream：串流委派（`src/orchestrator/a2a-router.ts`）

與 `_callLocal` 邏輯相同，差別：

```typescript
const sessionId = req.fromSessionId;  // 同樣共用（B2 修復：不再用 a2a-stream-${callId}）

// SSE 串流 prompt
POST agentEndpoint/sessions/:id/prompt/stream { message, attachments: resolvedAttachments }

// 每個子代理人事件包裝後轉發給主串流
onEvent({ ...evt, delegatedTo: toAgentId, delegationCallId: callId })
// 前台 TraceCard 顯示 delegation_start / delegation_end
```

---

## 需求 3：直接訪問跨主機代理人

> 前台點擊 遠端站點 代理人直接訪問，SESSION 要在遠端協調者處理，但本機要能管控到去刪除或新增

### 設計

#### Session 建立：Pi 主導，統一 ID（`src/routes/sessions.ts`）

```typescript
// agentDef.remoteOrchestrator 存在時
const session = await sessionStore.create({
  userId, agentId,
  remoteOrchestrator: agentDef.remoteOrchestrator,
  // 不含 agentEndpoint（Pi 側不直接打 runner）
});

// 帶入 Pi 生成的 sessionId，讓 遠端站點 沿用同一個 ID
POST http://remote-host:9001/api/sessions {
  agentId: remoteAgentId,
  sessionId: session.sessionId,   // ← 統一 ID（B1 修復）
  // Header: X-A2A-Secret, X-Forwarded-User
}

// 若 遠端站點 失敗 → rollback
await sessionStore.delete(session.sessionId);  // 不留孤兒（需求5）
```

#### 為何兩端各存一筆 sessions.json

這是**路由必要結構，不是資料重複**：

| 節點 | 記錄用途 |
|------|---------|
| Pi | `sessionId → remoteOrchestrator`，代理所有請求到 遠端站點 |
| 遠端站點 | `sessionId → agentEndpoint`，代理到 remote-agent-runner |

兩端用同一個 sessionId，刪除時 Pi 通知 遠端站點，遠端站點 清自己的記錄，不會不同步。

#### 前台訊息全程由 Pi 代理

```
前台 → POST Pi/api/sessions/:id/stream
  Pi 查 session.remoteOrchestrator → proxy → 遠端站點/api/sessions/:id/stream
  遠端站點 查自己的 session.agentEndpoint → proxy → remote-agent-runner SSE
  SSE 事件反向透傳回前台
```

---

## 需求 4：檔案上傳與委派附件

### 需求 4.1：委派時的附件同步

> 本機目標共用 `/shared`，不複製檔案；跨主機目標先把檔案上傳到遠端 FileService，再使用遠端回傳的有效路徑。

#### shareFileIds 處理（`src/routes/a2a.ts`）

```typescript
// 若上游已提供 resolvedAttachments（跨主機中繼場景，Pi 已處理完成）就直接沿用
if (parsed.data.resolvedAttachments?.length) {
  resolvedAttachments = parsed.data.resolvedAttachments;
} else {
  // userId 優先用 X-Forwarded-User header；delegate tool 不帶 header 時
  // fallback 到 sessionStore.get(fromSessionId)?.userId，再傳入 requestingSessionId
  // 讓 fileService.readFile 的 accessSessions 路徑也能通過
  const userId =
    req.headers['x-forwarded-user'] ||
    sessionStore.get(fromSessionId)?.userId ||
    'system';
  for (const fileId of shareFileIds) {
    const { buffer, record } = await fileService.readFile(fileId, userId, fromSessionId);
    const agentDef = agentRegistry.get(toAgentId);

    if (agentDef?.remoteOrchestrator) {
      // 跨主機：上傳到遠端 FileService
      POST remoteOrchestrator/api/files/upload (multipart)
      // Header: X-A2A-Secret, X-Forwarded-User
      // → { fileId: remoteFileId, storagePath: remoteStoragePath }
      resolvedAttachments.push({
        fileId: remoteRecord.fileId,
        containerPath: `/shared/${remoteRecord.storagePath}`,
        originalName: record.originalName,
        mimeType: record.mimeType,
      });
    } else {
      // 本機：Pi 與 runner 掛載同一個 /shared 目錄，不需複製
      resolvedAttachments.push({
        fileId: record.fileId,
        containerPath: `/shared/${record.storagePath}`,
        originalName: record.originalName,
        mimeType: record.mimeType,
      });
    }
  }
}
// /a2a/call 與 /a2a/call/stream 共用此解析函式。
// callReq 同時帶入 resolvedAttachments，並在 prompt 附加 [委派附件] 真實路徑；
// A2ARouter 再傳給 runner /prompt 或 /prompt/stream。
```

#### delegate tool 自動帶入 shareFileIds（`container/runner/src/tools/delegate.ts`）

AI 呼叫 `delegate_agent` 時**不需手動指定** `shareFileIds`。  
delegate tool 在 `execute()` 中自動從 `getSessionAttachments(fromSessionId)` 取當次 prompt 的附件，與 AI 可選傳入的 `shareFileIds` 合併後送出：

```typescript
// 自動帶入當前 session 的附件 fileId（無須 AI 手動指定）
const storedFileIds = getSessionAttachments(fromSessionId).map(a => a.fileId);
const mergedFileIds = [...new Set([...(p.shareFileIds ?? []), ...storedFileIds])];
// mergedFileIds 帶入 POST /a2a/call/stream { shareFileIds }
```

#### A2A 與 Runner 附件提示

```typescript
// a2a.ts 在本機/遠端路徑解析完成後，先把 [委派附件] 加入委派 prompt。
// POST /sessions/:id/prompt/stream 和 /prompt 仍共用以下 Runner 邏輯：
setSessionAttachments(sessionId, attachments);
await entry.session.prompt(appendAttachmentHint(message, attachments));

// 委派 prompt 已有 [委派附件] 時不重複附加；直接呼叫 Runner 時才補 [附件]。
function appendAttachmentHint(message: string, attachments: any[]): string {
  if (!attachments?.length) return message;
  if (message.includes('[委派附件]')) return message;
  const list = attachments.map(a =>
    `  • ${a.originalName}  路徑：${a.containerPath}  MIME：${a.mimeType}`
  ).join('\n');
  return `${message}\n\n[附件] 以下檔案已就緒，使用 read_shared_file 工具即可讀取內容：\n${list}`;
}
// AI 看到路徑後可呼叫 read_shared_file 工具讀取實際內容
```

---

### 需求 4.2：直接訪問跨主機代理人時上傳

> 直接訪問跨主機代理人：就直接上拋到遠端主機那邊協調者去對應

#### 路由判斷（`src/routes/sessions.ts` — `POST /:id/files`）

```typescript
if (session.remoteOrchestrator) {
  // 跨主機 session：proxy 到遠端，回傳遠端的 fileId（前台用此 ID 附在訊息中）
  POST session.remoteOrchestrator/api/files/upload
  return remoteRecord;  // 包含遠端 fileId，不需本機 registry
} else {
  // 本機 session：存 Pi FileService（含 accessSessions: [sessionId]）
  fileService.save(file, userId, accessSessions: [sessionId])
  return fileRecord;
}
```

#### 前台檔案面板：`GET /api/sessions/:id/files`

```typescript
if (session.remoteOrchestrator) {
  // 跨主機 session：proxy 到遠端 Orchestrator（同名端點）
  GET remoteOrchestrator/api/sessions/:id/files
} else {
  // 本機 session：直接用 fileService.listForSession(userId, sessionId)
  return fileService.listForSession(userId, sessionId);
}
```

前台 `ChatPage` 切換 session 時呼叫此端點，確保顯示的檔案面板對應到當前 session。刪除時改用 `DELETE /api/sessions/:id/files/:fileId`（proxy 到遠端或本機刪）。

#### 發訊息帶附件

```typescript
if (session.remoteOrchestrator) {
  // 跨主機 session：attachmentIds 已是遠端 fileId（上傳時 proxy 回傳的）
  // 直接傳給遠端 Orchestrator，無需轉換
  POST <remote-orchestrator>/api/messages/send { sessionId, message, attachmentIds }
} else {
  // 本機 session：查 FileService 取得 containerPath，帶入 runner
  containerPath = `/shared/${fileService.getMetadata(attachmentId).storagePath}`;
  POST runner/sessions/:id/prompt/stream { attachments: [{ containerPath, ... }] }
}
```

**關鍵**：不需要 `fileRegistry` 做 ID 轉換。遠端上傳時前台收到的就是遠端 fileId；本機上傳時前台收到的就是本機 fileId。兩者在各自系統都直接可用。

#### 前台使用 session-bound 路由（`pi/web`）

前台**必須使用** `POST /api/sessions/:id/files` 才能觸發上述路由選擇邏輯。

`pi/web/src/lib/api.ts`：

```typescript
piSessionFileUpload: async (sessionId: string, file: File, agentId?: string) => {
  // POST /api/orchestration/api/sessions/:id/files?agentId= (multipart)
},
```

`pi/web/src/pages/claw/ChatPage.tsx`：

```typescript
// handleFileSelect：有 activeSession 時用 session-bound 路由，帶入 agentId
const results = await Promise.all(
  files.map(f => activeSession
    ? api.piSessionFileUpload(activeSession.id, f, activeSession.agentId)   // ← ?agentId= 確保路由到正確跨主機 SessionRecord
    : api.piFileUpload(f))                                                   // ← fallback（尚未開始 session）
);
```

---

## 需求 6：工作區依代理人路由（`?agentId=`）

> 前台切換到 coder session 查工作區，應取得 coder runner 的 /workspace，而非 default runner

### 設計

#### Orchestrator workspace 路由（`src/routes/sessions.ts`）

```typescript
// GET /api/sessions/:id/workspace?agentId=coder
const agentId = req.query.agentId;  // 選填
const session = agentId
  ? (sessionStore.getByAgent(req.params.id, agentId) ?? sessionStore.get(req.params.id))
  : sessionStore.get(req.params.id);
// getByAgent 找到 coder 的 SessionRecord → agentEndpoint 指向 coder runner
// 代理到 coder runner /sessions/:id/workspace
// → 列出 coder 的 /workspace/<userId>/agent-config 使用者產出
```

#### Runner workspace endpoint（`container/runner/src/index.ts`）

```typescript
// 不依賴 session 在記憶體（runner 重啟後也能用）
app.get('/sessions/:sessionId/workspace', async (req, res) => {
  const userId = getSession(req.params.sessionId)?.userId
    ?? await readSessionMeta(req.params.sessionId);
  const files = await listFilesRecursive(userAgentDir(userId));
  res.json(files.map(f => ({ name, relativePath, size, modifiedAt })));
});
```

列舉時略過正式來源 symlink；下載、刪除、`write_workspace_file` 與
`link_workspace_file` 都會以 `realpath` 檢查，禁止穿越來源連結操作
`agents/<id>`。需要依 Skill 相對路徑修改共享 Agent 來源時，由 Pi built-in
shell/write/edit 經目前 cwd 的 symlink 執行；該修改會影響同 Agent 的所有
使用者。Runner 重啟後由 `<sessionId>.meta.json` 還原 `userId`，不會退回
列舉整個 `WORKSPACE_BASE`。

#### 前台呼叫（`pi/web/src/lib/api.ts` + `ChatPage.tsx`）

```typescript
// api.ts
piWorkspaceFiles: (sessionId, agentId?) =>
  get(`/api/sessions/${sessionId}/workspace${agentId ? `?agentId=${agentId}` : ''}`);

// ChatPage.tsx — activeSession.agentId 傳入
api.piWorkspaceFiles(activeSession.id, activeSession.agentId)
```

#### 狀態：✅ 符合（2026-06-12 實作）

---

## 需求 5：Session 管理精確（不孤兒）

> 跨主機我覺得本機應該不需要各自管各自的

### 設計

兩端各存一筆是**路由必要結構**（見需求 3 說明），但以下機制確保精確管理：

#### 建立時不孤兒（`src/routes/sessions.ts`）

三種失敗情境都有 rollback，確保不留孤兒記錄：

```typescript
// ── 跨主機 session ──
const session = await sessionStore.create({ remoteOrchestrator, ... });
const remoteResp = await fetch(`${REMOTE_ORCHESTRATOR}/api/sessions`, { ... });
if (!remoteResp.ok) {
  await sessionStore.delete(session.sessionId);  // 遠端站點 失敗 → rollback
}

// ── 本機 session ──
const session = await sessionStore.create({ agentEndpoint, ... });
const agentResp = await fetch(`${runner}/sessions`, { ... });
if (!agentResp.ok) {
  await sessionStore.delete(session.sessionId);  // runner 回應失敗 → rollback
}
// catch (runner 無法連線)
try { await sessionStore.delete(session.sessionId); } catch {}  // fetch 例外 → rollback
```

#### 刪除時 Cascading（`src/routes/sessions.ts`）

```typescript
DELETE /api/sessions/:id

// 取出所有共用此 sessionId 的記錄（主記錄 + 委派建立的子記錄）
const allRecords = sessionStore.getAllBySessionId(id);

// 對每筆記錄：
for (const r of allRecords) {
  if (r.remoteOrchestrator) await DELETE <remote-orchestrator>/api/sessions/:id  // 跨主機（等待，去重）
  if (r.agentEndpoint)      DELETE runner/sessions/:id          // 本機 runner（fire-and-forget）
}
// 移除所有本機 SessionRecord（一次清空）
await sessionStore.delete(id);
```

runner 刪除時同時移除 JSONL 和 `.meta.json`，workspace（per-user 共用目錄）不刪。

#### Runner 重啟 Auto-Restore

```typescript
async function getOrRestoreSession(sessionId: string): Promise<SessionEntry | null> {
  const existing = sessions.get(sessionId);
  if (existing) return existing;   // in-memory 命中

  // in-memory 沒有 → 嘗試從磁碟還原（runner 重啟場景）
  await fs.access(`sessions/${sessionId}.jsonl`);  // JSONL 存在 → 可還原
  const meta = JSON.parse(await fs.readFile(`sessions/${sessionId}.meta.json`));
  return createNewSession(sessionId, meta.userId);  // 帶原始 userId 重建
  // JSONL 不存在 → return null（session 已被正常刪除）
}
```

只要 JSONL 存在，runner 重啟後接到任何請求都能自動恢復，對話歷史不丟失。

---

## 修復清單

| # | 檔案 | 問題 | 修復 |
|---|------|------|------|
| B1 | `sessions.ts` | endpoint 分支建立 session 時未帶 `sessionId`，遠端站點 自己生成新 ID → Pi 查不到 → Session not found | 加入 `sessionId: parsed.data.sessionId` |
| B2 | `a2a-router.ts callStream` | 使用 `a2a-stream-${callId}` 臨時 ID，委派歷史寫到錯誤 JSONL；finally 刪除了 session | 改用 `fromSessionId`，移除 DELETE |
| B3 | `a2a-router.ts _callLocal/callStream` | runner 收到的 userId 是 `a2a:default`，`read_shared_file` 的 `/shared/<userId>/` 路徑算錯，附件讀取失敗 | 從 `sessionStore.get(fromSessionId)?.userId` 取真實 userId |
| B4 | `a2a.ts` + `a2a-router.ts` + `runner/index.ts` | `shareFileIds` 只同步了檔案，runner `/prompt` 請求未帶 `attachments`，AI 不知道附件路徑 | 新增 `resolvedAttachments`：a2a.ts 計算路徑，A2ARouter 帶進 runner prompt；runner 同步端點補 attachments 處理 |
| B5 | `sessions.ts` | 本機 runner 失敗時用 `archive`（軟刪除）而非 `delete`；`catch` 區塊沒有 rollback，runner 無法連線時留下孤兒 session | 改為 `delete`；catch 補 `sessionStore.delete()` rollback |
| B6 | `sessions.ts` | catch 區塊中 `session` 變數在 `try` 外不可存取，導致 rollback 程式碼無法編譯 | 用 `let createdSessionId` 在 try/catch 間共享 ID |
| B7 | `sessions.ts` + `messages.ts` + `session-store.ts` | 委派的 coder session 以 `participants` 嵌套在主記錄，`?agentId=coder` 查不到、路由也找不到 | A2ARouter 改用 `sessionStore.create()` 為委派代理人建立獨立 SessionRecord；SessionStore 改為 `${sessionId}:${agentId}` 雙鍵設計；messages.ts 改用 `getByAgent()` 路由 |
| B8 | `sessions.ts` + `session-store.ts` | `fileRegistry` 在 `SessionRecord` 中追蹤 fileId 映射，跨主機上傳時前台收到的已是遠端 fileId，不需轉換 | 移除 `fileRegistry`；`GET /:id/files` 改用 `remoteOrchestrator` 判斷直接 proxy 或 `listForSession()` |
| B9 | `sessions.ts` | 跨主機 session 檔案刪除走舊 `DELETE /api/files/:remoteId`，Pi 找不到該檔 | 新增 `DELETE /api/sessions/:id/files/:fileId`：有 `remoteOrchestrator` 則 proxy 到遠端 |
| B10 | `a2a-router.ts _callRemote` | 跨主機 A2A 委派完成後，在 Pi 沒有建立 SessionRecord → 前台 `?agentId=coder` 查不到委派 session | `_callRemote` 廣播成功後呼叫 `sessionStore.create({ remoteOrchestrator })` |
| B11 | `a2a.ts A2ACallSchema` | `resolvedAttachments` 不在 schema 中，遠端站點 接到跨主機委派請求時會丟棄已解析路徑，重新處理 shareFileIds 找不到 Pi 檔案 | 加入 `resolvedAttachments` 到 schema；若已提供則跳過 shareFileIds 處理 |
| B12 | `sessions.ts` + `messages.ts` + `pi/web api.ts` + `ChatPage.tsx` | `GET /api/sessions/:id/messages` 沒有代理人篩選，永遠打主記錄（default runner），切換到 coder session 看到的是 default 的歷史訊息 | 加入 `?agentId=` query param；後端用 `getByAgent()` 找正確 runner；前台兩處 `piMessages()` 呼叫都傳入 `activeSession.agentId` |
| B13 | `container/runner/src/index.ts` 同步 `/prompt` 端點 | 只訂閱 `text_delta` 事件，缺少 `turn:start`/`tool:*`/`agent:end` logging，且不回傳 `usage` → 委派代理人（coder）日誌靜默，`delegate:done` 顯示 `in=- out=- cost=-` | 改用與 `/prompt/stream` 相同的完整 `session.subscribe()` switch 處理；response 加入 `usage` 欄位 |
| G1 | `pi/web ChatPage.tsx` + `api.ts` | `handleFileSelect` 永遠呼叫 `api.piFileUpload()` 存 Pi 本機，跨主機 session 附件 遠端站點 讀不到 | 有 activeSession 時改用 `api.piSessionFileUpload(sessionId, file)` |
| B14 | `sessions.ts` + `messages.ts` + `api.ts` + `ChatPage.tsx` | files 與訊息控制端點若只用 `sessionStore.get(id)` 取第一筆，delegation 場景會把跨主機 participant 的上傳、訊息、停止、steer、follow-up 或壓縮送到主 Agent | files/workspace 端點以 `?agentId=`、訊息控制端點以 body `agentId` 搭配 `getByAgent()` 精確查找；遠端判斷、端點與 Agent ID 映射一律取自 target participant，前台呼叫帶入目前 `activeSession.agentId` |
