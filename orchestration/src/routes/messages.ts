/**
 * /api/messages 路由
 *
 * POST /api/messages/send       傳送訊息給代理人，SSE 串流回應
 * POST /api/messages/steer      傳送 steering 訊息（同步等待）
 * POST /api/messages/follow-up  傳送 follow-up 訊息
 *
 * 串流格式：Server-Sent Events (SSE)，每行為 AgentStreamEvent JSON
 */

import { Router } from 'express';
import { z } from 'zod';
import fetch from 'node-fetch';
import { getUserId } from '../middleware/auth.js';
import { A2A_SHARED_SECRET } from '../config.js';
import { eventLog } from '../logger.js';
import type { SessionStore } from '../session/session-store.js';
import type { FileService } from '../files/file-service.js';
import type { AgentStreamEvent, SessionRecord } from '../types.js';

/** session 所有權檢查：userid 不存在 = 將被 init() 就路過濰的舊 session，拒絕存取（不再用 undefined=allow 遏輯） */
function sessionBelongsTo(sessionUserId: string | undefined, requestUserId: string): boolean {
  if (!sessionUserId) return false; // 無 userId 的 session 不應存在（init 會过濰）
  return sessionUserId === requestUserId;
}

const SendMessageSchema = z.object({
  sessionId: z.string().min(1),
  message: z.string().min(1),
  attachmentIds: z.array(z.string()).optional(),
  modelOverride: z.string().optional(),
  /** 如果指定的 agentId 是 participant，則路由到該 participant 的 endpoint */
  agentId: z.string().optional(),
});

const SteerSchema = z.object({
  sessionId: z.string().min(1),
  message: z.string().min(1),
  agentId: z.string().optional(),
});

const AbortSchema = z.object({
  sessionId: z.string().min(1),
  agentId: z.string().optional(),
  reason: z.string().optional(),
});

function getTargetSession(
  sessionStore: SessionStore,
  primarySession: SessionRecord,
  requestAgentId?: string,
): SessionRecord | undefined {
  return requestAgentId && requestAgentId !== primarySession.agentId
    ? sessionStore.getByAgent(primarySession.sessionId, requestAgentId)
    : primarySession;
}

function getRemoteAgentId(req: import('express').Request, targetSession: SessionRecord): string {
  const agentRegistry = (req.app as any)._agentRegistry as {
    get(id: string): { remoteAgentId?: string } | undefined;
  } | undefined;
  return agentRegistry?.get(targetSession.agentId)?.remoteAgentId ?? targetSession.agentId;
}

// 從 node-fetch Response 的 SSE body 管道到 Express Response
// 並自動注入 agentId 到每個事件
async function pipeSSE(
  agentResp: Awaited<ReturnType<typeof fetch>>,
  sessionId: string,
  res: import('express').Response,
  sessionStore: SessionStore,
  req: import('express').Request,
  agentId?: string,
) {
  if (!agentResp.ok) {
    const errText = await agentResp.text();
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ type: 'error', message: errText, sessionId })}\n\n`);
      res.end();
    }
    return;
  }

  const { Readable } = await import('stream');
  const body = agentResp.body as any;
  // node-fetch 對 localhost 可能回傳 Node.js PassThrough（非 Web ReadableStream）
  const nodeStream = typeof body?.pipe === 'function' ? body : Readable.fromWeb(body);
  let buffer = '';

  // 安全寫入：client 斷線（writableEnded）或底層 socket 錯誤時靜默忽略
  const safeSend = (line: string) => {
    if (res.writableEnded) return;
    try { res.write(line); } catch { /* ECONNABORTED/EPIPE: client disconnected */ }
  };

  nodeStream.on('data', (chunk: Buffer) => {
    if (res.writableEnded) { nodeStream.destroy(); return; }
    buffer += chunk.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (res.writableEnded) break;
      if (line.startsWith('data: ')) {
        try {
          const evt = JSON.parse(line.slice(6)) as AgentStreamEvent;
          // 注入 agentId（若事件本身沒有提供）
          const enriched = agentId && !(evt as any).agentId
            ? { ...evt, agentId }
            : evt;
          safeSend(`data: ${JSON.stringify(enriched)}\n\n`);
          if (evt.type === 'done' && (evt as any).usage) {
            sessionStore.updateUsage(sessionId, agentId ?? '', (evt as any).usage).catch(() => {});
            // LLM 服務無回應時 runner 靜默回傳 in=0 out=0
            // 偵測此狀況並補發 error 事件，讓前端顯示明確錯誤訊息
            const usage = (evt as any).usage as { inputTokens?: number; outputTokens?: number };
            if ((usage.inputTokens ?? 0) === 0 && (usage.outputTokens ?? 0) === 0) {
              safeSend(`data: ${JSON.stringify({ type: 'error', code: 'LLM_UNAVAILABLE', message: 'AI 服務暫時無法連線，請稍後再試', sessionId })}\n\n`);
            }
            // 注入 context_usage 事件（讓前端顯示 context 用量進度條）
            // 從 AgentRegistry 取得該代理人的 contextWindow 設定
            const agentReg = (req.app as any)._agentRegistry as { get(id: string): { contextWindow?: number } | undefined } | undefined;
            const ctxWindow = (evt as any).contextWindow
              ?? (agentId ? (agentReg?.get(agentId)?.contextWindow ?? 0) : 0);
            // Current context fill is not cumulative request usage. The runner sends
            // the authoritative value after compaction/overhead reconciliation.
            const ctxTokens = (evt as any).contextInputTokens ?? 0;
            if (ctxWindow > 0 && ctxTokens > 0) {
              const ctxPercent = Math.min(100, Math.round((ctxTokens / ctxWindow) * 100));
              safeSend(`data: ${JSON.stringify({ type: 'context_usage', tokens: ctxTokens, contextWindow: ctxWindow, percent: ctxPercent, sessionId })}\n\n`);
            }
          }
        } catch {
          // 解析失敗則原樣輸出
          safeSend(line + '\n\n');
        }
      }
    }
  });

  nodeStream.on('end', () => { if (!res.writableEnded) res.end(); });
  nodeStream.on('error', (err: Error) => {
    if (!res.writableEnded) {
      safeSend(`data: ${JSON.stringify({ type: 'error', message: err.message, sessionId })}\n\n`);
      res.end();
    }
  });
  // 安全網：destroy() 只觸發 close 事件（不一定觸發 end/error），確保 res.end() 被呼叫
  nodeStream.on('close', () => { if (!res.writableEnded) res.end(); });

  // client 斷線（瀏覽器關閉/重整）→ 銷毀上游 stream，釋放 runner 資源
  req.on('close', () => nodeStream.destroy());

  // socket error（ECONNABORTED 等）→ 確保 stream 同步清除，不留 zombie 連線
  res.socket?.on('error', () => { nodeStream.destroy(); });
}

export function buildMessagesRouter(
  sessionStore: SessionStore,
  fileService: FileService,
) {
  const router = Router();

  /**
   * POST /api/messages/send
   * 轉發到 agent endpoint 的 /sessions/:id/prompt/stream，回傳 SSE 串流
   */
  router.post('/send', async (req, res) => {
    const userId = getUserId(req);
    const parsed = SendMessageSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.message });
    }

    const { sessionId, message, attachmentIds, modelOverride, agentId: requestAgentId } = parsed.data;

    const session = sessionStore.get(sessionId);
    if (!session || !sessionBelongsTo(session.userId, userId)) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // 若請求指定了 agentId，使用 getByAgent 尋找對應記錄（委派子 session 有自己的 SessionRecord）
    const targetSession = getTargetSession(sessionStore, session, requestAgentId);
    if (!targetSession || !sessionBelongsTo(targetSession.userId, userId)) {
      return res.status(404).json({ error: `Session participant not found: ${requestAgentId}` });
    }
    const effectiveEndpoint = targetSession.agentEndpoint;
    const effectiveAgentId = targetSession.agentId;
    const remoteAgentId = getRemoteAgentId(req, targetSession);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    // 轉發到遠端 Orchestrator（用同一 sessionId）
    if (targetSession.remoteOrchestrator) {
      const remoteAbort = new AbortController();
      const remoteConnectTimer = setTimeout(() => remoteAbort.abort(), 45_000);
      try {
        // 遠端 session 的 attachmentIds 已是遠端的 fileId（小客端上傳時 proxy 到遠端並回傳遠端 ID）
        const sendBody = JSON.stringify({
          sessionId,
          message,
          attachmentIds: (attachmentIds && attachmentIds.length > 0) ? attachmentIds : undefined,
          modelOverride,
          agentId: remoteAgentId,
        });
        const remoteHeaders = { 'Content-Type': 'application/json', 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId };
        let resp = await fetch(`${targetSession.remoteOrchestrator}/api/messages/send`, {
          method: 'POST',
          headers: remoteHeaders,
          body: sendBody,
          signal: remoteAbort.signal,
        });
        clearTimeout(remoteConnectTimer);
        // Auto-heal：遠端 Orchestrator 重啟後 session 可能從 sessions.json 遺失
        // 嘗試在遠端重建 session 後重試
        if (resp.status === 404) {
          const recoverResp = await fetch(`${targetSession.remoteOrchestrator}/api/sessions`, {
            method: 'POST',
            headers: remoteHeaders,
            body: JSON.stringify({ agentId: remoteAgentId, sessionId }),
          });
          if (recoverResp.ok || recoverResp.status === 201) {
            eventLog.heal(sessionId, 'remote');
            resp = await fetch(`${targetSession.remoteOrchestrator}/api/messages/send`, {
              method: 'POST',
              headers: remoteHeaders,
              body: sendBody,
            });
          }
        }
        return pipeSSE(resp, sessionId, res, sessionStore, req, effectiveAgentId);
      } catch (err: any) {
        clearTimeout(remoteConnectTimer);
        const errMsg: string = (err as Error).message ?? String(err);
        const isTimeout = (err as Error).name === 'AbortError';
        const isConnRefused = errMsg.includes('ECONNREFUSED') || errMsg.includes('ENOTFOUND') || errMsg.includes('ECONNRESET');
        const friendlyMsg = isTimeout
          ? '遠端 Orchestrator 連線逾時，請確認服務是否正在執行'
          : isConnRefused
            ? `遠端 Orchestrator 無法連線（${targetSession.remoteOrchestrator}），請確認服務是否已啟動`
            : errMsg;
        res.write(`data: ${JSON.stringify({ type: 'error', message: friendlyMsg, sessionId })}\n\n`);
        return res.end();
      }
    }

    // 準備本機附件
    const attachments = await Promise.all(
      (attachmentIds ?? []).map(async (fileId) => {
        const meta = fileService.getMetadata(fileId);
        if (!meta) return null;
        return { fileId, containerPath: `/shared/${meta.storagePath}`, originalName: meta.originalName, mimeType: meta.mimeType };
      }),
    ).then((a) => a.filter(Boolean));

    // 轉發到本機 Agent HTTP Runner（主 runner 或 participant runner）
    if (effectiveEndpoint) {
      // 45 秒連線逾時：防止代理人容器閒置/冷啟動時 fetch 無限等待導致前端 sending 僵死
      const agentAbort = new AbortController();
      const agentConnectTimer = setTimeout(() => agentAbort.abort(), 45_000);
      try {
        let resp = await fetch(`${effectiveEndpoint}/sessions/${sessionId}/prompt/stream`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message, attachments }),
          signal: agentAbort.signal,
        });
        clearTimeout(agentConnectTimer); // 已取得回應標頭，清除連線逾時計時器
        // Auto-heal：Runner 重啟後 session 不在記憶體中（或 JSONL 遺失）→ 404
        // 自動重建 session 後重試，使用者可繼續對話（歷史從 JSONL 還原或重新開始）
        if (resp.status === 404) {
          const recoverResp = await fetch(`${effectiveEndpoint}/sessions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId, userId: session.userId ?? 'anonymous' }),
          });
          if (recoverResp.ok) {
            eventLog.heal(sessionId, 'local');
            resp = await fetch(`${effectiveEndpoint}/sessions/${sessionId}/prompt/stream`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ message, attachments }),
            });
          }
        }
        // Runner 並發保護：session 正在處理中 → 409 SESSION_BUSY
        // agent_end 事件觸發後 session.prompt() 仍可能尚未 resolve（底層清理延遲），
        // 此時送入新訊息會觸發 library 的 "already processing" guard。
        // Runner 已在 SSE headers 送出前回傳 409，此處轉為友善的 SSE error 事件。
        if (resp.status === 409) {
          res.write(`data: ${JSON.stringify({ type: 'error', code: 'SESSION_BUSY', message: 'Agent 正在處理前一則訊息，請稍後再試', sessionId })}\n\n`);
          return res.end();
        }
        return pipeSSE(resp, sessionId, res, sessionStore, req, effectiveAgentId);
      } catch (err: any) {
        clearTimeout(agentConnectTimer);
        const errMsg: string = (err as Error).message ?? String(err);
        const isTimeout = (err as Error).name === 'AbortError';
        const isConnRefused = errMsg.includes('ECONNREFUSED') || errMsg.includes('ENOTFOUND') || errMsg.includes('ECONNRESET');
        const friendlyMsg = isTimeout
          ? '代理人連線逾時（45 秒），代理人可能正在啟動中，請稍後重試'
          : isConnRefused
            ? `代理人容器無法連線（${effectiveEndpoint}），請確認服務是否已啟動`
            : errMsg;
        res.write(`data: ${JSON.stringify({ type: 'error', message: friendlyMsg, sessionId })}\n\n`);
        return res.end();
      }
    }

    res.write(`data: ${JSON.stringify({ type: 'error', message: 'No agent endpoint configured for this session', sessionId })}\n\n`);
    res.end();
  });

  /**
   * POST /api/messages/abort
   */
  router.post('/abort', async (req, res) => {
    const userId = getUserId(req);
    const parsed = AbortSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.message });

    const { sessionId, agentId: requestAgentId, reason } = parsed.data;
    const session = sessionStore.get(sessionId);
    if (!session || !sessionBelongsTo(session.userId, userId)) return res.status(404).json({ error: 'Session not found' });

    const targetSession = getTargetSession(sessionStore, session, requestAgentId);
    if (!targetSession || !sessionBelongsTo(targetSession.userId, userId)) {
      return res.status(404).json({ error: `Session participant not found: ${requestAgentId}` });
    }

    if (targetSession.remoteOrchestrator) {
      try {
        const remoteAgentId = getRemoteAgentId(req, targetSession);
        const resp = await fetch(`${targetSession.remoteOrchestrator}/api/messages/abort`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId },
          body: JSON.stringify({ sessionId, agentId: remoteAgentId, reason }),
        });
        if (!resp.ok) return res.status(resp.status).json({ error: await resp.text() });
        return res.json(await resp.json());
      } catch (err: any) {
        return res.status(502).json({ error: err.message });
      }
    }

    const endpoint = targetSession.agentEndpoint;
    if (!endpoint) return res.status(400).json({ error: 'No agent endpoint configured for this session' });

    try {
      const resp = await fetch(`${endpoint}/sessions/${sessionId}/abort`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: reason ?? 'user_abort' }),
      });
      if (!resp.ok) return res.status(resp.status).json({ error: await resp.text() });
      return res.json(await resp.json());
    } catch (err: any) {
      return res.status(502).json({ error: err.message });
    }
  });

  /**
   * POST /api/messages/steer
   */
  router.post('/steer', async (req, res) => {
    const userId = getUserId(req);
    const parsed = SteerSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.message });

    const { sessionId, message, agentId: requestAgentId } = parsed.data;
    const session = sessionStore.get(sessionId);
    if (!session || !sessionBelongsTo(session.userId, userId)) return res.status(404).json({ error: 'Session not found' });

    const targetSession = getTargetSession(sessionStore, session, requestAgentId);
    if (!targetSession || !sessionBelongsTo(targetSession.userId, userId)) {
      return res.status(404).json({ error: `Session participant not found: ${requestAgentId}` });
    }

    if (targetSession.remoteOrchestrator) {
      try {
        const remoteAgentId = getRemoteAgentId(req, targetSession);
        const resp = await fetch(`${targetSession.remoteOrchestrator}/api/messages/steer`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId },
          body: JSON.stringify({ sessionId, message, agentId: remoteAgentId }),
        });
        return res.json({ ok: resp.ok });
      } catch (err: any) {
        return res.status(502).json({ error: err.message });
      }
    }

    if (targetSession.agentEndpoint) {
      try {
        const resp = await fetch(`${targetSession.agentEndpoint}/sessions/${sessionId}/steer`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message }),
        });
        return res.json({ ok: resp.ok });
      } catch (err: any) {
        return res.status(502).json({ error: err.message });
      }
    }

    res.status(400).json({ error: 'No agent endpoint configured for this session' });
  });

  /**
   * POST /api/messages/follow-up
   */
  router.post('/follow-up', async (req, res) => {
    const userId = getUserId(req);
    const parsed = SteerSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.message });

    const { sessionId, message, agentId: requestAgentId } = parsed.data;
    const session = sessionStore.get(sessionId);
    if (!session || !sessionBelongsTo(session.userId, userId)) return res.status(404).json({ error: 'Session not found' });

    const targetSession = getTargetSession(sessionStore, session, requestAgentId);
    if (!targetSession || !sessionBelongsTo(targetSession.userId, userId)) {
      return res.status(404).json({ error: `Session participant not found: ${requestAgentId}` });
    }

    if (targetSession.remoteOrchestrator) {
      try {
        const remoteAgentId = getRemoteAgentId(req, targetSession);
        const resp = await fetch(`${targetSession.remoteOrchestrator}/api/messages/follow-up`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId },
          body: JSON.stringify({ sessionId, message, agentId: remoteAgentId }),
        });
        return res.json({ ok: resp.ok });
      } catch (err: any) {
        return res.status(502).json({ error: err.message });
      }
    }

    if (targetSession.agentEndpoint) {
      try {
        const resp = await fetch(`${targetSession.agentEndpoint}/sessions/${sessionId}/follow-up`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message }),
        });
        return res.json({ ok: resp.ok });
      } catch (err: any) {
        return res.status(502).json({ error: err.message });
      }
    }

    res.status(400).json({ error: 'No agent endpoint configured for this session' });
  });

  /**
   * POST /api/messages/compact
   * 手動觸發 context 壓縮，SSE 串流回傳 compaction_start / compaction_end / done
   */
  router.post('/compact', async (req, res) => {
    const userId = getUserId(req);
    const parsed = z.object({
      sessionId: z.string().min(1),
      agentId: z.string().optional(),
      customInstructions: z.string().optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.message });

    const { sessionId, agentId: requestAgentId, customInstructions } = parsed.data;
    const session = sessionStore.get(sessionId);
    if (!session || !sessionBelongsTo(session.userId, userId)) return res.status(404).json({ error: 'Session not found' });

    const targetSession = getTargetSession(sessionStore, session, requestAgentId);
    if (!targetSession || !sessionBelongsTo(targetSession.userId, userId)) {
      return res.status(404).json({ error: `Session participant not found: ${requestAgentId}` });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const sendErr = (msg: string) => {
      res.write(`data: ${JSON.stringify({ type: 'error', message: msg, sessionId })}\n\n`);
      res.end();
    };

    if (targetSession.remoteOrchestrator) {
      try {
        const remoteAgentId = getRemoteAgentId(req, targetSession);
        const resp = await fetch(`${targetSession.remoteOrchestrator}/api/messages/compact`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId },
          body: JSON.stringify({ sessionId, agentId: remoteAgentId, customInstructions }),
        });
        return pipeSSE(resp, sessionId, res, sessionStore, req, targetSession.agentId);
      } catch (err: any) {
        return sendErr(err.message);
      }
    }

    const effectiveEndpoint = targetSession.agentEndpoint;

    if (effectiveEndpoint) {
      try {
        const resp = await fetch(`${effectiveEndpoint}/sessions/${sessionId}/compact/stream`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ customInstructions }),
        });
        return pipeSSE(resp, sessionId, res, sessionStore, req, targetSession.agentId);
      } catch (err: any) {
        return sendErr(err.message);
      }
    }

    sendErr('No agent endpoint configured for this session');
  });

  return router;
}
