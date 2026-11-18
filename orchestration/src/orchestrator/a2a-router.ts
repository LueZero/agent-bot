/**
 * A2ARouter  (Agent-to-Agent 路由器)
 *
 * 支援三種呼叫模式：
 *   1. 本機呼叫 — 目標代理人在同一 orchestrator，透過其 agent runner HTTP 端點呼叫
 *   2. 遠端 orchestrator 代理 — 目標代理人設有 remoteOrchestrator（跨主機），
 *      透過該遠端 orchestrator 的 /a2a/call(/stream) 轉發，不直連 runner endpoint
 *   3. 廣播遠端 — 目標代理人未知，廣播到 REMOTE_ORCHESTRATORS 清單
 *
 * ⚠ 已移除 ContainerPool 依賴。直接使用代理人設定中的 endpoint 欄位（HTTP agent runner）。
 *
 * remoteOrchestrator 路由優先於 endpoint 直連，修正跨主機 endpoint（localhost）
 * 在委派端無法解析、導致 fetch failed 的問題。
 *
 * 使用共享密鑰 (A2A_SHARED_SECRET) 作為身分驗證。
 */

import { nanoid } from 'nanoid';
import fetch from 'node-fetch';
import {
  A2A_SHARED_SECRET,
  ORCHESTRATOR_BASE_URL,
  REMOTE_ORCHESTRATORS,
} from '../config.js';
import type { AgentRegistry } from './agent-registry.js';
import type { SessionStore } from '../session/session-store.js';
import type { A2ARequest, A2AResult } from '../types.js';
import { eventLog } from '../logger.js';

/** SESSION_BUSY (409) 重試間隔（ms），最多重試 BUSY_RETRY_DELAYS.length 次 */
const BUSY_RETRY_DELAYS = [400, 800, 1500, 2500, 4000] as const;

export class A2ARouter {
  // callId → result（in-memory）；每筆結果保留 5 分鐘後自動清除，防止記憶體洩漏
  private results = new Map<string, A2AResult>();
  private readonly RESULT_TTL_MS = 5 * 60 * 1000; // 5 minutes

  constructor(
    private readonly agentRegistry: AgentRegistry,
    private readonly sessionStore?: SessionStore,
  ) {}

  /** 儲存 A2A 結果並設定 TTL 自動清除，防止 results Map 無限成長 */
  private _setResult(callId: string, result: A2AResult): void {
    this.results.set(callId, result);
    setTimeout(() => this.results.delete(callId), this.RESULT_TTL_MS);
  }

  /**
   * 判斷 URL 是否指向本機 Orchestrator，防止委派迴圈。
   * 與 sessions.ts 的 isSelf() 邏輯保持一致。
   */
  private _isSelf(url: string): boolean {
    try {
      const u = new URL(url);
      const self = new URL(ORCHESTRATOR_BASE_URL);
      const selfPort = self.port || (self.protocol === 'https:' ? '443' : '80');
      const targetPort = u.port || (u.protocol === 'https:' ? '443' : '80');
      return u.hostname === self.hostname && targetPort === selfPort;
    } catch { return false; }
  }

  /**
   * 發起 A2A 呼叫（同步等待結果）
   *
   * 1. 先查本機是否有該 agentId（且有 HTTP endpoint）
   * 2. 若無，廣播到所有遠端節點
   */
  async call(req: A2ARequest): Promise<A2AResult> {
    const callId = nanoid();
    // 若上游未帶 traceId（最頂層呼叫），在此生成；沿整個委派鏈傳遞
    if (!req.traceId) req.traceId = nanoid(8);
    const result: A2AResult = {
      callId,
      fromAgentId: req.fromAgentId,
      toAgentId: req.toAgentId,
      status: 'pending',
      startedAt: Date.now(),
    };
    this._setResult(callId, result);

    const localAgent = this.agentRegistry.get(req.toAgentId);
    console.log(`[A2ARouter:call] to=${req.toAgentId} found=${!!localAgent} remoteOrchestrator=${localAgent?.remoteOrchestrator ?? 'none'} endpoint=${localAgent?.endpoint ?? 'none'}`);

    // 若代理人設有 remoteOrchestrator（且非自身），跳過直連 runner，透過遠端 orchestrator 呼叫。
    // 修正：endpoint（localhost）在跨主機環境中指向遠端機器，主機無法解析 → fetch failed。
    if (localAgent?.remoteOrchestrator && !this._isSelf(localAgent.remoteOrchestrator)) {
      const effectiveAgentId = localAgent.remoteAgentId ?? req.toAgentId;
      const effectiveReq = effectiveAgentId !== req.toAgentId ? { ...req, toAgentId: effectiveAgentId } : req;
      console.log(`[A2ARouter:call] → remoteOrchestrator path: ${localAgent.remoteOrchestrator} effectiveAgentId=${effectiveAgentId}`);
      return this._callRemote(callId, effectiveReq, result, undefined, localAgent.remoteOrchestrator);
    }
    if (localAgent?.endpoint) {
      console.log(`[A2ARouter:call] → local endpoint path: ${localAgent.endpoint}`);
      return this._callLocal(callId, req, result, localAgent.endpoint);
    } else {
      console.log(`[A2ARouter:call] → broadcast remote path REMOTE_ORCHESTRATORS=${REMOTE_ORCHESTRATORS.join(',')||'(empty)'}`);
      return this._callRemote(callId, req, result);
    }
  }

  /** 查詢 A2A 呼叫結果 */
  getResult(callId: string): A2AResult | undefined {
    return this.results.get(callId);
  }

  // ── 本機呼叫（透過 agent runner HTTP endpoint）───────────────────────────

  private async _callLocal(
    callId: string,
    req: A2ARequest,
    result: A2AResult,
    agentEndpoint: string,
  ): Promise<A2AResult> {
    result.status = 'running';
    // 使用 fromSessionId 作為 session ID，讓目標代理人共用同一個 session
    const sessionId = req.fromSessionId;

    // 從 sessionStore 取得原始 userId，讓目標 runner 的工作目錄和 shared 路徑正確
    const realUserId = req.forwardedUserId
      ?? this.sessionStore?.get(req.fromSessionId)?.userId
      ?? `a2a:${req.fromAgentId}`;

    try {
      // 1. 在目標 agent runner 建立/接續 session
      const createResp = await fetch(`${agentEndpoint}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, userId: realUserId }),
        signal: AbortSignal.timeout(15000),
      });

      if (!createResp.ok) {
        throw new Error(`Create session failed: HTTP ${createResp.status} ${await createResp.text()}`);
      }

      // 為委派代理人建立獨立 SessionRecord（若已存在則跳過，確保冪等）
      if (this.sessionStore && !this.sessionStore.getByAgent(sessionId, req.toAgentId)) {
        const agentDef = this.agentRegistry.get(req.toAgentId);
        this.sessionStore.create({
          sessionId,
          userId: realUserId,
          agentId: req.toAgentId,
          agentEndpoint,
          // 若目標代理人同時有 remoteOrchestrator（如 odt），也一併記錄
          // 讓前台 ?agentId=xxx 可路由訊息，刪除時也能通知遠端清理
          ...(agentDef?.remoteOrchestrator ? { remoteOrchestrator: agentDef.remoteOrchestrator } : {}),
        }).catch(() => {});
      }

      // 若目標代理人有 remoteOrchestrator（跨主機代理人，但走直連 runner）
      // 需額外在遠端 Orchestrator 建立 session，讓遠端有路由記錄
      {
        const agentDef = this.agentRegistry.get(req.toAgentId);
        if (agentDef?.remoteOrchestrator) {
          fetch(`${agentDef.remoteOrchestrator}/api/sessions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-A2A-Secret': A2A_SHARED_SECRET,
              'X-Forwarded-User': realUserId,
            },
            body: JSON.stringify({
              agentId: agentDef.remoteAgentId ?? req.toAgentId,
              sessionId,
            }),
            signal: AbortSignal.timeout(10000),
          }).catch((err) => {
            console.warn(`[A2ARouter] Remote session create failed (${agentDef.remoteOrchestrator}): ${err.message}`);
          });
        }
      }

      // 2. 發送 prompt（同步模式，等待完整結果）
      const promptPreview = req.prompt.length > 80 ? req.prompt.slice(0, 80) + '...' : req.prompt;
      eventLog.a2a('delegate:start', `${req.fromAgentId} → ${req.toAgentId}`, { session: req.fromSessionId, callId, traceId: req.traceId, prompt: promptPreview });

      // 帶 retry 的 prompt 呼叫：當目標 session 正忙（409 SESSION_BUSY）時以退讓間隔重試
      // 每次 fetch 使用 req.timeoutMs（若設定）或 120s，同時也尊重整體超時
      // 使用 AbortSignal.any 組合個別 fetch 超時與整體超時，防止 retry 循環超出預期總時長
      const overallSignal = req.timeoutMs ? AbortSignal.timeout(req.timeoutMs) : undefined;
      let promptResp!: Awaited<ReturnType<typeof fetch>>;
      for (let attempt = 0; attempt <= BUSY_RETRY_DELAYS.length; attempt++) {
        if (overallSignal?.aborted) break;
        const fetchSignal = overallSignal
          ? AbortSignal.any([overallSignal, AbortSignal.timeout(Math.min(req.timeoutMs!, 120000))])
          : AbortSignal.timeout(120000);
        promptResp = await fetch(`${agentEndpoint}/sessions/${sessionId}/prompt`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: req.prompt,
            attachments: req.resolvedAttachments,
          }),
          signal: fetchSignal,
        });
        if (promptResp.status !== 409 || attempt >= BUSY_RETRY_DELAYS.length) break;
        const delay = BUSY_RETRY_DELAYS[attempt];
        eventLog.a2a('delegate:busy-retry', `${req.fromAgentId} → ${req.toAgentId} attempt ${attempt + 1}`, { callId, delay });
        await new Promise(r => setTimeout(r, delay));
      }

      if (!promptResp.ok) {
        // 若 runner 回 404，表示 in-memory session 已遺失（runner 重啟或 GC）
        // 標記該 session 在 orchestrator 端為 stale，讓下次呼叫自動重建
        if (promptResp.status === 404) {
          this.sessionStore?.markStale(sessionId, req.toAgentId).catch(() => {});
          console.warn(`[A2ARouter] Runner session stale (404) for ${req.toAgentId}:${sessionId} — marked stale in store`);
        }
        throw new Error(`Prompt failed: HTTP ${promptResp.status} ${await promptResp.text()}`);
      }

      const data = await promptResp.json() as { result: string; usage?: any };
      result.status = 'done';
      result.result = data.result;
      result.usage = data.usage;
      const resultPreview = (data.result ?? '').slice(0, 80);
      eventLog.a2a('delegate:done', `${req.fromAgentId} → ${req.toAgentId}`, {
        session: req.fromSessionId, callId, traceId: req.traceId,
        in: data.usage?.inputTokens ?? 0, out: data.usage?.outputTokens ?? 0,
        cost: data.usage?.totalCostUsd?.toFixed(6) ?? '0',
        result: resultPreview + (data.result?.length > 80 ? '...' : ''),
      });
      eventLog.a2a('local', `${req.fromAgentId} -> ${req.toAgentId}`, { session: req.fromSessionId, callId, traceId: req.traceId });
    } catch (err: any) {
      result.status = 'error';
      result.errorMessage = err.message ?? String(err);
      eventLog.a2a('delegate:error', `${req.fromAgentId} → ${req.toAgentId}: ${err.message}`, { callId });
      eventLog.a2a('error', `${req.fromAgentId} -> ${req.toAgentId}: ${err.message}`, { callId });
      console.error(`[A2ARouter] Local call failed (${req.toAgentId}):`, err.message);
    } finally {
      result.finishedAt = Date.now();
      this._setResult(callId, result);
      // 委派完成後不再刪除 session（共用 sessionId，讓目標代理人保留歷史）
    }

    return result;
  }

  /**
   * 串流呼叫目標代理人，透過 onEvent callback 接收子代理人的所有 SSE 事件。
   * 用於 A2A 委派時在主串流中即時顯示子代理人的思考過程。
   *
   * @param signal 外部取消信號（如 client 斷線）。觸發時立即中止下游 fetch 與 stream，
   *               防止 zombie connection 堆積耗盡 orchestrator 的 file descriptor。
   */
  async callStream(
    req: A2ARequest,
    onEvent: (event: Record<string, unknown>) => void,
    signal?: AbortSignal,
  ): Promise<A2AResult> {
    const callId = nanoid();
    const result: A2AResult = {
      callId,
      fromAgentId: req.fromAgentId,
      toAgentId: req.toAgentId,
      status: 'running',
      startedAt: Date.now(),
    };

    if (!req.traceId) req.traceId = nanoid(8);

    const localAgent = this.agentRegistry.get(req.toAgentId);
    console.log(`[A2ARouter:callStream] to=${req.toAgentId} found=${!!localAgent} remoteOrchestrator=${localAgent?.remoteOrchestrator ?? 'none'} endpoint=${localAgent?.endpoint ?? 'none'} isSelf=${localAgent?.remoteOrchestrator ? this._isSelf(localAgent.remoteOrchestrator) : 'n/a'}`);

    // 若代理人設有 remoteOrchestrator（且非自身），透過遠端 orchestrator 代理 SSE 串流。
    // 修正：endpoint（localhost）在跨主機環境中指向遠端機器，主機無法解析 → fetch failed。
    // 與 call() 和 sessions.ts 保持一致的路由邏輯。
    if (localAgent?.remoteOrchestrator && !this._isSelf(localAgent.remoteOrchestrator)) {
      if (signal?.aborted) {
        result.status = 'error';
        result.errorMessage = 'Cancelled before start';
        result.finishedAt = Date.now();
        this._setResult(callId, result);
        return result;
      }
      const effectiveAgentId = localAgent.remoteAgentId ?? req.toAgentId;
      const effectiveReq = effectiveAgentId !== req.toAgentId ? { ...req, toAgentId: effectiveAgentId } : req;
      console.log(`[A2ARouter:callStream] → remoteOrchestrator SSE path: ${localAgent.remoteOrchestrator} effectiveAgentId=${effectiveAgentId}`);
      return this._callRemoteOrchestratorStream(callId, effectiveReq, result, localAgent.remoteOrchestrator, req.toAgentId, onEvent, signal);
    }

    // 若目標是遠端代理人（無 endpoint），降級為同步呼叫並包成 delegation 事件
    if (!localAgent?.endpoint) {
      // 外部 signal 已取消時直接返回
      if (signal?.aborted) {
        result.status = 'error';
        result.errorMessage = 'Cancelled before start';
        result.finishedAt = Date.now();
        this._setResult(callId, result);
        return result;
      }
      onEvent({ type: 'delegation_start', delegatedTo: req.toAgentId, delegationCallId: callId });
      // 傳入外部 signal 讓 _callRemote 也能被取消
      const syncResult = await this._callRemote(callId, req, result, signal);
      onEvent({
        type: syncResult.status === 'done' ? 'delegation_end' : 'delegation_error',
        delegatedTo: req.toAgentId,
        delegationCallId: callId,
        result: syncResult.result,
        message: syncResult.errorMessage,
      });
      return syncResult;
    }

    // 使用 fromSessionId 共用同一個 session（與 _callLocal 一致）
    const sessionId = req.fromSessionId;
    const realUserId = req.forwardedUserId
      ?? this.sessionStore?.get(req.fromSessionId)?.userId
      ?? `a2a:${req.fromAgentId}`;

    // ── 建立內部 AbortController ──────────────────────────────────────────────
    // 宣告在 try 之外，確保 catch 區塊也能清除計時器
    // 同時回應外部 signal（client 斷線）與逾時，任一觸發都中止下游 stream
    // 預設 270s（= DELEGATE_TIMEOUT_MS code default）不得超過 RUNNER_PROMPT_TIMEOUT_MS（300s）避免底層先切斷
    // 實際運行時 req.timeoutMs 永遠會由 delegate tool 的 DELEGATE_TIMEOUT_MS 填入，此為游水
    const innerAbortCtrl = new AbortController();
    const streamTimeoutMs = req.timeoutMs ?? 270000;
    const streamTimeoutId = setTimeout(() => {
      if (!innerAbortCtrl.signal.aborted) {
        innerAbortCtrl.abort(new Error('A2A stream timeout'));
      }
    }, streamTimeoutMs);

    // 外部 signal（如 client 斷線）觸發時一併中止
    if (signal) {
      if (signal.aborted) {
        innerAbortCtrl.abort(signal.reason);
      } else {
        signal.addEventListener('abort', () => {
          if (!innerAbortCtrl.signal.aborted) innerAbortCtrl.abort(signal.reason);
        }, { once: true });
      }
    }

    try {
      // 建立/接續 session（session 已存在時 runner 直接返回 existing）
      await fetch(`${localAgent.endpoint}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, userId: realUserId }),
        signal: AbortSignal.timeout(15000),
      });

      // 為委派代理人建立獨立 SessionRecord（若已存在則跳過，確保冪等）
      if (this.sessionStore && !this.sessionStore.getByAgent(sessionId, req.toAgentId)) {
        this.sessionStore.create({
          sessionId,
          userId: realUserId,
          agentId: req.toAgentId,
          agentEndpoint: localAgent.endpoint,
        }).catch(() => {});
      }

      // 發送 delegation_start 事件（包含 traceId 供下游 runner 日誌使用）
      onEvent({ type: 'delegation_start', delegatedTo: req.toAgentId, delegationCallId: callId, traceId: req.traceId });

      const promptPreview = req.prompt.length > 80 ? req.prompt.slice(0, 80) + '...' : req.prompt;
      eventLog.a2a('delegate:start', `${req.fromAgentId} → ${req.toAgentId}`, { session: sessionId, callId, traceId: req.traceId, prompt: promptPreview });

      // SSE 串流 prompt — 使用 innerAbortCtrl.signal（可被外部或逾時取消）
      // 帶 retry：當目標 session 正忙（409 SESSION_BUSY）時以退讓間隔重試
      let sseResp!: Awaited<ReturnType<typeof fetch>>;
      for (let attempt = 0; attempt <= BUSY_RETRY_DELAYS.length; attempt++) {
        if (innerAbortCtrl.signal.aborted) break;
        sseResp = await fetch(`${localAgent.endpoint}/sessions/${sessionId}/prompt/stream`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: req.prompt,
            attachments: req.resolvedAttachments,
          }),
          signal: innerAbortCtrl.signal,
        });
        if (sseResp.status !== 409 || attempt >= BUSY_RETRY_DELAYS.length) break;
        const delay = BUSY_RETRY_DELAYS[attempt];
        eventLog.a2a('delegate:busy-retry', `stream ${req.fromAgentId} → ${req.toAgentId} attempt ${attempt + 1}`, { callId, delay });
        // 在等待期間若外部 signal 觸發，立即中止等待
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, delay);
          innerAbortCtrl.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(innerAbortCtrl.signal.reason ?? new Error('A2A stream aborted'));
          }, { once: true });
        });
      }

      if (!sseResp.ok || !sseResp.body) {
        throw new Error(`SSE request failed: HTTP ${sseResp.status}`);
      }

      const textParts: string[] = [];
      let buffer = '';

      const { Readable } = await import('stream');
      const nodeStream = typeof (sseResp.body as any)?.pipe === 'function'
        ? sseResp.body as NodeJS.ReadableStream
        : Readable.fromWeb(sseResp.body as any);

      // 關鍵修復：當 innerAbortCtrl 中止（超時或外部取消），明確銷毀 nodeStream
      // 確保 await new Promise<void> 一定能 resolve/reject，防止 zombie connection 堆積
      innerAbortCtrl.signal.addEventListener('abort', () => {
        if (typeof (nodeStream as any).destroy === 'function') {
          (nodeStream as any).destroy(innerAbortCtrl.signal.reason ?? new Error('A2A stream aborted'));
        }
      }, { once: true });

      // settled guard：防止 'end' 與 'error' 同時觸發時 resolve 被呼叫兩次
      // （雖然 Node.js stream 機制保證兩者互斥，此 guard 使意圖明確且防禦未來變更）
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const settle = (fn: () => void) => { if (!settled) { settled = true; fn(); } };

        nodeStream.on('data', (chunk: Buffer) => {
          buffer += chunk.toString();
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            try {
              const evt = JSON.parse(line.slice(6)) as Record<string, unknown>;
              // 包裝成 delegation 子事件
              onEvent({ ...evt, delegatedTo: req.toAgentId, delegationCallId: callId });
              if (evt.type === 'text_delta' && typeof evt.delta === 'string') {
                textParts.push(evt.delta);
              }
              if (evt.type === 'done') {
                result.usage = (evt as any).usage;
              }
            } catch { /* skip malformed or onEvent error – do not crash stream */ }
          }
        });
        nodeStream.on('end', () => settle(resolve));
        nodeStream.on('error', (err: Error) => {
          // stream 被主動 destroy（超時/斷線）時讓 Promise resolve，
          // 後續再依 innerAbortCtrl.signal.aborted 判斷是否拋出 abort 錯誤
          settle(() => { if (innerAbortCtrl.signal.aborted) resolve(); else reject(err); });
        });
      });

      // 若串流被中止（超時或外部取消），以錯誤形式傳給外層 catch
      if (innerAbortCtrl.signal.aborted) {
        const reason = innerAbortCtrl.signal.reason as Error | undefined;
        throw reason ?? new Error('A2A stream aborted');
      }

      result.status = 'done';
      result.result = textParts.join('');
      const resultPreview = result.result.slice(0, 80);
      eventLog.a2a('delegate:done', `${req.fromAgentId} → ${req.toAgentId}`, {
        session: sessionId, callId, traceId: req.traceId,
        in: result.usage?.inputTokens ?? 0, out: result.usage?.outputTokens ?? 0,
        cost: (result.usage as any)?.totalCostUsd?.toFixed(6) ?? '0',
        result: resultPreview + (result.result.length > 80 ? '...' : ''),
      });
      eventLog.a2a('stream', `${req.fromAgentId} -> ${req.toAgentId}`, { session: sessionId, callId, traceId: req.traceId });
      onEvent({ type: 'delegation_end', delegatedTo: req.toAgentId, delegationCallId: callId, result: result.result });
    } catch (err: any) {
      result.status = 'error';
      result.errorMessage = err.message;
      eventLog.a2a('delegate:error', `stream ${req.fromAgentId} → ${req.toAgentId}: ${err.message}`, { callId });
      eventLog.a2a('error', `stream ${req.fromAgentId} -> ${req.toAgentId}: ${err.message}`, { callId });
      // delegation_error 事件：catch 中的 onEvent 若拋錯，允許傳播（外層 a2a.ts 會 catch）
      try {
        onEvent({ type: 'delegation_error', message: err.message, delegatedTo: req.toAgentId, delegationCallId: callId });
      } catch { /* onEvent callback 失敗時靜默忽略，確保後續 abort 和 finally 正常執行 */ }
      // 超時或外部取消時，主動 abort 目標 runner 以釋放 SESSION_BUSY 鎖，
      // 否則目標 runner 仍繼續執行，下次委派/重試會拿到 409 SESSION_BUSY 並卡住
      if (localAgent?.endpoint && (innerAbortCtrl.signal.aborted || signal?.aborted)) {
        fetch(`${localAgent.endpoint}/sessions/${sessionId}/abort`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'a2a_stream_timeout' }),
          signal: AbortSignal.timeout(5000),
        }).catch((e: Error) => {
          console.warn(`[A2ARouter] Failed to abort downstream runner (${req.toAgentId}): ${e.message}`);
        });
      }
    } finally {
      // clearTimeout 放在 finally 保證無論 try/catch 哪條路徑都會清除，防止 timer 洩漏
      clearTimeout(streamTimeoutId);
      result.finishedAt = Date.now();
      this._setResult(callId, result);
      // 不刪除 session：共用 fromSessionId，讓對話歷史保留
    }

    return result;
  }

  // ── 遠端 orchestrator 代理 SSE 串流（remoteOrchestrator 欄位指定時使用）─────────────

  /**
   * 透過代理人指定的 remoteOrchestrator 代理 SSE 串流委派。
   * 用於跨主機代理人（agent.json 有 remoteOrchestrator 且非自身），
   * 確保委派結果以 SSE 即時回傳，而非降級為同步呼叫。
   *
   * @param origToAgentId 原始 toAgentId（用於 delegation_* 事件與 sessionStore 記錄）
   */
  private async _callRemoteOrchestratorStream(
    callId: string,
    req: A2ARequest,
    result: A2AResult,
    remoteOrchestratorUrl: string,
    origToAgentId: string,
    onEvent: (event: Record<string, unknown>) => void,
    signal?: AbortSignal,
  ): Promise<A2AResult> {
    const innerAbortCtrl = new AbortController();
    const streamTimeoutMs = req.timeoutMs ?? 270000;
    const streamTimeoutId = setTimeout(() => {
      if (!innerAbortCtrl.signal.aborted) {
        innerAbortCtrl.abort(new Error('A2A remote orchestrator stream timeout'));
      }
    }, streamTimeoutMs);

    if (signal) {
      if (signal.aborted) {
        innerAbortCtrl.abort(signal.reason);
      } else {
        signal.addEventListener('abort', () => {
          if (!innerAbortCtrl.signal.aborted) innerAbortCtrl.abort(signal.reason);
        }, { once: true });
      }
    }

    const realUserId = req.forwardedUserId
      ?? this.sessionStore?.get(req.fromSessionId)?.userId
      ?? `a2a:${req.fromAgentId}`;

    try {
      const promptPreview = req.prompt.length > 80 ? req.prompt.slice(0, 80) + '...' : req.prompt;
      eventLog.a2a('delegate:start', `${req.fromAgentId} → ${origToAgentId} (via ${remoteOrchestratorUrl})`, {
        session: req.fromSessionId, callId, traceId: req.traceId, prompt: promptPreview,
      });
      console.log(`[A2ARouter:remoteOrchestratorStream] → POST ${remoteOrchestratorUrl}/a2a/call/stream toAgentId=${req.toAgentId} origToAgentId=${origToAgentId} session=${req.fromSessionId}`);

      onEvent({ type: 'delegation_start', delegatedTo: origToAgentId, delegationCallId: callId, traceId: req.traceId });

      const sseResp = await fetch(`${remoteOrchestratorUrl}/a2a/call/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-A2A-Secret': A2A_SHARED_SECRET,
          'X-A2A-Origin': ORCHESTRATOR_BASE_URL,
          'X-Forwarded-User': realUserId,
        },
        body: JSON.stringify({ ...req, waitForResult: true }),
        signal: innerAbortCtrl.signal,
      });

      if (!sseResp.ok || !sseResp.body) {
        const body = await (sseResp as any).text?.().catch(() => '(unreadable)');
        console.error(`[A2ARouter:remoteOrchestratorStream] HTTP error: ${sseResp.status} url=${remoteOrchestratorUrl}/a2a/call/stream body=${body}`);
        throw new Error(`Remote orchestrator SSE failed: HTTP ${sseResp.status} ${body}`);
      }

      const textParts: string[] = [];
      let buffer = '';

      const { Readable } = await import('stream');
      const nodeStream = typeof (sseResp.body as any)?.pipe === 'function'
        ? sseResp.body as NodeJS.ReadableStream
        : Readable.fromWeb(sseResp.body as any);

      innerAbortCtrl.signal.addEventListener('abort', () => {
        if (typeof (nodeStream as any).destroy === 'function') {
          (nodeStream as any).destroy(innerAbortCtrl.signal.reason ?? new Error('A2A remote stream aborted'));
        }
      }, { once: true });

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const settle = (fn: () => void) => { if (!settled) { settled = true; fn(); } };

        nodeStream.on('data', (chunk: Buffer) => {
          buffer += chunk.toString();
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            try {
              const evt = JSON.parse(line.slice(6)) as Record<string, unknown>;
              // 透傳遠端事件（已含 delegatedTo/delegationCallId），補上本地 callId
              onEvent({ ...evt, delegationCallId: evt.delegationCallId ?? callId });
              if (evt.type === 'text_delta' && typeof evt.delta === 'string') {
                textParts.push(evt.delta);
              }
              if (evt.type === 'done') {
                result.usage = (evt as any).usage;
              }
            } catch { /* skip malformed */ }
          }
        });
        nodeStream.on('end', () => settle(resolve));
        nodeStream.on('error', (err: Error) => {
          settle(() => { if (innerAbortCtrl.signal.aborted) resolve(); else reject(err); });
        });
      });

      if (innerAbortCtrl.signal.aborted) {
        const reason = innerAbortCtrl.signal.reason as Error | undefined;
        throw reason ?? new Error('A2A remote stream aborted');
      }

      result.status = 'done';
      result.result = textParts.join('');
      const resultPreview = result.result.slice(0, 80);
      eventLog.a2a('delegate:done', `${req.fromAgentId} → ${origToAgentId}`, {
        session: req.fromSessionId, callId, traceId: req.traceId,
        in: (result.usage as any)?.inputTokens ?? 0,
        out: (result.usage as any)?.outputTokens ?? 0,
        cost: (result.usage as any)?.totalCostUsd?.toFixed(6) ?? '0',
        result: resultPreview + (result.result.length > 80 ? '...' : ''),
      });

      // 為跨主機委派代理人建立 SessionRecord（供前台 ?agentId= 查詢）
      if (this.sessionStore && !this.sessionStore.getByAgent(req.fromSessionId, origToAgentId)) {
        this.sessionStore.create({
          sessionId: req.fromSessionId,
          userId: realUserId,
          agentId: origToAgentId,
          remoteOrchestrator: remoteOrchestratorUrl,
        }).catch(() => {});
      }

      onEvent({ type: 'delegation_end', delegatedTo: origToAgentId, delegationCallId: callId, result: result.result });

    } catch (err: any) {
      result.status = 'error';
      result.errorMessage = err.message;
      console.error(`[A2ARouter:remoteOrchestratorStream] FAILED to=${origToAgentId} via=${remoteOrchestratorUrl} error=${err.message}`);
      eventLog.a2a('delegate:error', `remote stream ${req.fromAgentId} → ${origToAgentId}: ${err.message}`, { callId });
      try {
        onEvent({ type: 'delegation_error', message: err.message, delegatedTo: origToAgentId, delegationCallId: callId });
      } catch { /* ignore onEvent error */ }
    } finally {
      clearTimeout(streamTimeoutId);
      result.finishedAt = Date.now();
      this._setResult(callId, result);
    }

    return result;
  }

  // ── 遠端呼叫（廣播到 REMOTE_ORCHESTRATORS）──────────────────────────────

  private async _callRemote(
    callId: string,
    req: A2ARequest,
    result: A2AResult,
    externalSignal?: AbortSignal,
    /** 代理人指定的 remoteOrchestrator URL，優先嘗試；fallback 到 REMOTE_ORCHESTRATORS */
    preferredUrl?: string,
  ): Promise<A2AResult> {
    result.status = 'running';
    const realUserId = req.forwardedUserId
      ?? this.sessionStore?.get(req.fromSessionId)?.userId
      ?? `a2a:${req.fromAgentId}`;

    const remoteUrls = preferredUrl
      ? [preferredUrl, ...REMOTE_ORCHESTRATORS.filter(u => u !== preferredUrl)]
      : REMOTE_ORCHESTRATORS;
    if (remoteUrls.length === 0) {
      result.status = 'error';
      result.errorMessage = preferredUrl
        ? `Remote orchestrator unreachable: ${preferredUrl}`
        : `Agent "${req.toAgentId}" not found locally and no remote orchestrators configured`;
      result.finishedAt = Date.now();
      return result;
    }

    // 合併外部 signal 與逾時：任一觸發都中止遠端呼叫
    // 預設與 callStream 保持一致（270s = DELEGATE_TIMEOUT_MS code default）
    const remoteAbortCtrl = new AbortController();
    const remoteTimeoutMs = req.timeoutMs ?? 270000;
    const remoteTimeoutId = setTimeout(() => {
      if (!remoteAbortCtrl.signal.aborted) {
        remoteAbortCtrl.abort(new Error('remote call timeout'));
      }
    }, remoteTimeoutMs);

    if (externalSignal) {
      if (externalSignal.aborted) {
        remoteAbortCtrl.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener('abort', () => {
          if (!remoteAbortCtrl.signal.aborted) remoteAbortCtrl.abort(externalSignal.reason);
        }, { once: true });
      }
    }

    try {
      for (const baseUrl of remoteUrls) {
        if (remoteAbortCtrl.signal.aborted) break;
        try {
          const resp = await fetch(`${baseUrl}/a2a/call`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-A2A-Secret': A2A_SHARED_SECRET,
              'X-A2A-Origin': ORCHESTRATOR_BASE_URL,
              'X-Forwarded-User': realUserId,
            },
            body: JSON.stringify({ ...req, waitForResult: true }),
            signal: remoteAbortCtrl.signal,
          });

          if (resp.status === 404) continue;
          if (!resp.ok) {
            console.warn(`[A2ARouter] Remote ${baseUrl} returned ${resp.status}`);
            continue;
          }

          const data = await resp.json() as A2AResult;
          Object.assign(result, data);
          result.finishedAt = Date.now();
          this._setResult(callId, result);
          eventLog.a2a('remote', `${req.fromAgentId} -> ${req.toAgentId}@${baseUrl}`, { session: req.fromSessionId, callId });

          // 為跨主機委派代理人建立獨立 SessionRecord（供前台 ?agentId= 查詢與 getByAgent 路由）
          if (this.sessionStore && !this.sessionStore.getByAgent(req.fromSessionId, req.toAgentId)) {
            const agentDef = this.agentRegistry.get(req.toAgentId);
            this.sessionStore.create({
              sessionId: req.fromSessionId,
              userId: realUserId,
              agentId: req.toAgentId,
              remoteOrchestrator: agentDef?.remoteOrchestrator ?? baseUrl,
            }).catch(() => {});
          }

          return result;
        } catch (err: any) {
          if (remoteAbortCtrl.signal.aborted) break; // 外部取消，停止重試
          console.warn(`[A2ARouter] Remote ${baseUrl} error:`, err.message);
        }
      }
    } finally {
      clearTimeout(remoteTimeoutId);
    }

    result.status = 'error';
    result.errorMessage = remoteAbortCtrl.signal.aborted
      ? `Remote call cancelled: ${(remoteAbortCtrl.signal.reason as Error)?.message ?? 'aborted'}`
      : `Agent "${req.toAgentId}" not found on any remote orchestrator`;
    result.finishedAt = Date.now();
    this._setResult(callId, result);
    return result;
  }
}
