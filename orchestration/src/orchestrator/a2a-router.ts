/**
 * A2ARouter  (Agent-to-Agent 路由器)
 *
 * 支援兩種呼叫模式：
 *   1. 本機呼叫 — 目標代理人在同一 orchestrator，透過其 agent runner HTTP 端點呼叫
 *   2. 遠端呼叫 — 目標代理人在另一台機器，透過 HTTP 轉發到遠端 orchestrator
 *
 * ⚠ 已移除 ContainerPool 依賴。直接使用代理人設定中的 endpoint 欄位（HTTP agent runner）。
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

export class A2ARouter {
  // callId → result（in-memory）
  private results = new Map<string, A2AResult>();

  constructor(
    private readonly agentRegistry: AgentRegistry,
    private readonly sessionStore?: SessionStore,
  ) {}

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
    this.results.set(callId, result);

    const localAgent = this.agentRegistry.get(req.toAgentId);

    if (localAgent?.endpoint) {
      return this._callLocal(callId, req, result, localAgent.endpoint);
    } else {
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
    const realUserId = this.sessionStore?.get(req.fromSessionId)?.userId ?? `a2a:${req.fromAgentId}`;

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
          // 讓前台 ?agentId=odt 可路由訊息，刪除時也能通知遠端清理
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
      const promptResp = await fetch(`${agentEndpoint}/sessions/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: req.prompt,
          attachments: req.resolvedAttachments,
        }),
        signal: req.timeoutMs
          ? AbortSignal.timeout(req.timeoutMs)
          : AbortSignal.timeout(120000),
      });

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
      this.results.set(callId, result);
      // 委派完成後不再刪除 session（共用 sessionId，讓目標代理人保留歷史）
    }

    return result;
  }

  /**
   * 串流呼叫目標代理人，透過 onEvent callback 接收子代理人的所有 SSE 事件。
   * 用於 A2A 委派時在主串流中即時顯示子代理人的思考過程。
   */
  async callStream(
    req: A2ARequest,
    onEvent: (event: Record<string, unknown>) => void,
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

    // 若目標是遠端代理人，降級為同步呼叫並包成 delegation 事件
    if (!localAgent?.endpoint) {
      onEvent({ type: 'delegation_start', delegatedTo: req.toAgentId, delegationCallId: callId });
      const syncResult = await this._callRemote(callId, req, result);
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
    const realUserId = this.sessionStore?.get(req.fromSessionId)?.userId ?? `a2a:${req.fromAgentId}`;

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

      // SSE 串流 prompt
      const sseResp = await fetch(`${localAgent.endpoint}/sessions/${sessionId}/prompt/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: req.prompt,
          attachments: req.resolvedAttachments,  // 將已解析的附件路徑傳給 runner
        }),
        signal: req.timeoutMs ? AbortSignal.timeout(req.timeoutMs) : AbortSignal.timeout(120000),
      });

      if (!sseResp.ok || !sseResp.body) {
        throw new Error(`SSE request failed: HTTP ${sseResp.status}`);
      }

      const textParts: string[] = [];
      let buffer = '';

      const { Readable } = await import('stream');
      const nodeStream = typeof (sseResp.body as any)?.pipe === 'function'
        ? sseResp.body as NodeJS.ReadableStream
        : Readable.fromWeb(sseResp.body as any);

      await new Promise<void>((resolve, reject) => {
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
            } catch { /* skip malformed */ }
          }
        });
        nodeStream.on('end', resolve);
        nodeStream.on('error', reject);
      });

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
      onEvent({ type: 'delegation_error', message: err.message, delegatedTo: req.toAgentId, delegationCallId: callId });
    } finally {
      result.finishedAt = Date.now();
      this.results.set(callId, result);
      // 不刪除 session：共用 fromSessionId，讓對話歷史保留
    }

    return result;
  }

  // ── 遠端呼叫（跨主機）────────────────────────────────────────────────────

  private async _callRemote(
    callId: string,
    req: A2ARequest,
    result: A2AResult,
  ): Promise<A2AResult> {
    result.status = 'running';

    const remoteUrls = REMOTE_ORCHESTRATORS;
    if (remoteUrls.length === 0) {
      result.status = 'error';
      result.errorMessage = `Agent "${req.toAgentId}" not found locally and no remote orchestrators configured`;
      result.finishedAt = Date.now();
      return result;
    }

    for (const baseUrl of remoteUrls) {
      try {
        const resp = await fetch(`${baseUrl}/a2a/call`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-A2A-Secret': A2A_SHARED_SECRET,
            'X-A2A-Origin': ORCHESTRATOR_BASE_URL,
          },
          body: JSON.stringify({ ...req, waitForResult: true }),
          signal: req.timeoutMs
            ? AbortSignal.timeout(req.timeoutMs)
            : AbortSignal.timeout(120000),
        });

        if (resp.status === 404) continue;
        if (!resp.ok) {
          console.warn(`[A2ARouter] Remote ${baseUrl} returned ${resp.status}`);
          continue;
        }

        const data = await resp.json() as A2AResult;
        Object.assign(result, data);
        result.finishedAt = Date.now();
        this.results.set(callId, result);
        eventLog.a2a('remote', `${req.fromAgentId} -> ${req.toAgentId}@${baseUrl}`, { session: req.fromSessionId, callId });

        // 為跨主機委派代理人建立獨立 SessionRecord（供前台 ?agentId= 查詢與 getByAgent 路由）
        if (this.sessionStore && !this.sessionStore.getByAgent(req.fromSessionId, req.toAgentId)) {
          const realUserId = this.sessionStore.get(req.fromSessionId)?.userId ?? `a2a:${req.fromAgentId}`;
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
        console.warn(`[A2ARouter] Remote ${baseUrl} error:`, err.message);
      }
    }

    result.status = 'error';
    result.errorMessage = `Agent "${req.toAgentId}" not found on any remote orchestrator`;
    result.finishedAt = Date.now();
    this.results.set(callId, result);
    return result;
  }
}

