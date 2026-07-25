/**
 * /a2a  路由  (Agent-to-Agent 端點)
 *
 * POST /a2a/call              → 接受 A2A 呼叫（同步等待結果）
 * POST /a2a/call/stream       → 接受 A2A 呼叫（SSE 串流）
 * GET  /a2a/result/:callId    → 查詢 A2A 呼叫結果
 * GET  /a2a/agents            → 列出本機可被呼叫的代理人
 *
 * 使用 A2A_SHARED_SECRET 驗證，不使用 JWT。
 */

import { Router } from 'express';
import { z } from 'zod';
import { A2A_SHARED_SECRET } from '../config.js';
import type { A2ARouter } from '../orchestrator/a2a-router.js';
import type { SessionStore } from '../session/session-store.js';
import type { FileService } from '../files/file-service.js';

const A2ACallSchema = z.object({
  fromAgentId: z.string().min(1),
  fromSessionId: z.string().min(1),
  toAgentId: z.string().min(1),
  prompt: z.string().min(1),
  shareFileIds: z.array(z.string()).optional(),
  /**
   * 上游已解析的附件（跨主機中繼時由 Pi 填入後傳給 ODT）。
   * 若存在則直接使用，跳過 shareFileIds 重新處理（ODT 不持有 Pi 的檔案）。
   */
  resolvedAttachments: z.array(z.object({
    fileId: z.string(),
    containerPath: z.string(),
    originalName: z.string(),
    mimeType: z.string(),
  })).optional(),
  waitForResult: z.boolean().default(true),
  timeoutMs: z.number().optional(),
});

function verifyA2ASecret(req: import('express').Request): boolean {
  // 若 A2A_SHARED_SECRET 未設定（空字串），允許所有呼叫（本機開發模式）
  if (!A2A_SHARED_SECRET) return true;
  const secret = req.headers['x-a2a-secret'];
  return secret === A2A_SHARED_SECRET;
}

export function buildA2ARouter(a2aRouter: A2ARouter, sessionStore?: SessionStore, fileService?: FileService) {
  const router = Router();

  /** Resolve the authenticated user identity once and carry it across A2A hops. */
  const resolveForwardedUserId = (
    data: z.infer<typeof A2ACallSchema>,
    req: import('express').Request,
  ): string | undefined => {
    const headerUserId = req.headers['x-forwarded-user'];
    return (typeof headerUserId === 'string' && headerUserId)
      || sessionStore?.get(data.fromSessionId)?.userId
      || undefined;
  };

  /** Resolve file IDs independently from the task prompt for both sync and SSE delegation. */
  const resolveCallAttachments = async (
    data: z.infer<typeof A2ACallSchema>,
    req: import('express').Request,
  ) => {
    const resolvedAttachments = [...(data.resolvedAttachments ?? [])];
    if (resolvedAttachments.length > 0) {
      const prompt = data.prompt.includes('[委派附件]')
        ? data.prompt
        : `${data.prompt}\n\n[委派附件]\n以下為本次任務可直接讀取的附件路徑，請使用 read_shared_file：\n${resolvedAttachments
            .map(file => `- ${file.originalName}：${file.containerPath}（${file.mimeType}）`)
            .join('\n')}`;
      return { ...data, prompt, resolvedAttachments };
    }
    if (!data.shareFileIds?.length || !fileService || !sessionStore) {
      return { ...data, resolvedAttachments: undefined };
    }

    const userId = (req.headers['x-forwarded-user'] as string)
      || sessionStore.get(data.fromSessionId)?.userId
      || 'system';
    for (const fileId of data.shareFileIds) {
      try {
        const { buffer, record } = await fileService.readFile(fileId, userId, data.fromSessionId);
        const agentDef = (req.app as any)._agentRegistry?.get(data.toAgentId);
        const targetOrchestrator = agentDef?.remoteOrchestrator;
        if (targetOrchestrator) {
          const form = new FormData();
          form.append('file', new Blob([new Uint8Array(buffer)], { type: record.mimeType }), record.originalName);
          form.append('sessionId', data.fromSessionId);
          const uploadResp = await fetch(`${targetOrchestrator}/api/files/upload`, {
            method: 'POST',
            headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId },
            body: form as any,
          }).catch((e: any) => { console.warn('[A2A] share file to remote failed:', e.message); return null; });
          if (uploadResp?.ok) {
            const remoteRecord = await uploadResp.json() as { fileId: string; storagePath: string };
            resolvedAttachments.push({
              fileId: remoteRecord.fileId,
              containerPath: `/shared/${remoteRecord.storagePath}`,
              originalName: record.originalName,
              mimeType: record.mimeType,
            });
          }
        } else {
          resolvedAttachments.push({
            fileId: record.fileId,
            containerPath: `/shared/${record.storagePath}`,
            originalName: record.originalName,
            mimeType: record.mimeType,
          });
        }
      } catch (e: any) {
        console.warn(`[A2A] shareFileIds: failed to sync file ${fileId}:`, e.message);
      }
    }
    const prompt = resolvedAttachments.length > 0 && !data.prompt.includes('[委派附件]')
      ? `${data.prompt}\n\n[委派附件]\n以下為本次任務可直接讀取的附件路徑，請使用 read_shared_file：\n${resolvedAttachments
          .map(file => `- ${file.originalName}：${file.containerPath}（${file.mimeType}）`)
          .join('\n')}`
      : data.prompt;
    return { ...data, prompt, resolvedAttachments: resolvedAttachments.length ? resolvedAttachments : undefined };
  };

  // A2A 鑑權 middleware
  router.use((req, res, next) => {
    if (!verifyA2ASecret(req)) {
      return res.status(401).json({ error: 'Invalid A2A secret' });
    }
    next();
  });

  /**
   * POST /a2a/call
   * 同步等待目標代理人回應
   */
  router.post('/call', async (req, res) => {
    const parsed = A2ACallSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.message });
    }

    const registry = (req.app as any)._agentRegistry;
    if (registry && !registry.get(parsed.data.toAgentId)) {
      return res.status(404).json({ error: `Agent "${parsed.data.toAgentId}" not found on this node` });
    }

    try {
      const callReq = {
        ...await resolveCallAttachments(parsed.data, req),
        forwardedUserId: resolveForwardedUserId(parsed.data, req),
      };
      const result = await a2aRouter.call(callReq);
      console.log(`[A2A] call ${parsed.data.fromAgentId} → ${parsed.data.toAgentId} status=${result.status}`);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * POST /a2a/call/stream
   * SSE 串流委派——返回子代理人的完整事件流
   *
   * 關鍵修復：綁定 req.on('close') 以偵測 client 斷線（delegate.ts abort）。
   * 斷線時立即取消 callStream 下游的 agent fetch 與 nodeStream，
   * 防止 zombie connection 堆積耗盡 orchestrator 的 file descriptor。
   */
  router.post('/call/stream', async (req, res) => {
    const parsed = A2ACallSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.message });
    }

    const registry = (req.app as any)._agentRegistry;
    if (registry && !registry.get(parsed.data.toAgentId)) {
      return res.status(404).json({ error: `Agent "${parsed.data.toAgentId}" not found` });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const send = (data: object) => {
      if (res.writableEnded) return;
      try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch { /* client disconnected */ }
    };

    // 建立外部取消控制器：client 斷線（delegate.ts abort/timeout）時立即中止 callStream
    const abortCtrl = new AbortController();
    const onClientClose = () => {
      if (!abortCtrl.signal.aborted) abortCtrl.abort(new Error('client disconnected'));
    };
    req.on('close', onClientClose);

    try {
      const callReq = {
        ...await resolveCallAttachments(parsed.data, req),
        forwardedUserId: resolveForwardedUserId(parsed.data, req),
      };
      await a2aRouter.callStream(callReq, (evt) => send(evt), abortCtrl.signal);
    } catch (err: any) {
      send({ type: 'error', message: err.message });
    } finally {
      req.off('close', onClientClose);
      if (!res.writableEnded) res.end();
    }
  });

  /**
   * GET /a2a/result/:callId
   * 查詢 fire-and-forget A2A 呼叫結果
   */
  router.get('/result/:callId', (req, res) => {
    const result = a2aRouter.getResult(req.params.callId);
    if (!result) {
      return res.status(404).json({ error: 'Call not found' });
    }
    res.json(result);
  });

  /**
   * GET /a2a/agents
   * 宣告本機可被 A2A 呼叫的代理人列表（供節點發現）
   */
  router.get('/agents', (req, res) => {
    const registry = (req.app as any)._agentRegistry;
    if (!registry) return res.json([]);
    const agents = registry
      .list()
      .filter((a: any) => a.a2aEnabled !== false)
      .map((a: any) => ({ id: a.id, name: a.name, description: a.description, endpoint: a.endpoint }));
    res.json(agents);
  });

  return router;
}
