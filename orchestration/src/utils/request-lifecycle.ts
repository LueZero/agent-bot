import fetch, { type RequestInit } from 'node-fetch';
import { StreamFailure } from './sse.js';
import { timeoutSignal, failureCode, failureMessage, requestLifecycle, RUN_ID_PATTERN, MAX_POLICY_TIMEOUT_MS } from './execution-policy.js';
import { readNodePolicy } from '../orchestrator/execution-policy.js';
import type { Response } from 'express';
import { pipeline } from 'node:stream/promises';

export const MAX_RUN_TIMEOUT_MS = MAX_POLICY_TIMEOUT_MS;
export { failureCode, requestLifecycle, RUN_ID_PATTERN };

export async function fetchWithHeaderTimeout(url: string, options: RequestInit, signal: AbortSignal, timeoutMs = readNodePolicy().connectTimeoutMs) {
  signal.throwIfAborted();
  const lifetime = timeoutSignal(timeoutMs, signal);
  try {
    return await fetch(url, { ...options, signal: lifetime.signal });
  } catch (error) {
    if (lifetime.signal.aborted && !signal.aborted) throw new StreamFailure('CONNECT_TIMEOUT', '代理人連線逾時，請確認服務狀態');
    // No response headers means the target never accepted the work (e.g. a port proxy that accepts then resets).
    if (!signal.aborted && ['TARGET_UNAVAILABLE', 'STREAM_INCOMPLETE', 'TRANSPORT_ERROR'].includes(failureCode(error))) {
      console.warn(`[transport] ${url.replace(/\?.*$/, '')} unreachable: ${String(error)}`);
      throw new StreamFailure('TARGET_UNAVAILABLE', '代理人服務目前無法連線，請稍後再試');
    }
    throw error;
  } finally {
    lifetime.dispose();
  }
}

export async function forwardDownload(url: string, headers: RequestInit['headers'], res: Response): Promise<void> {
  let lifetime: ReturnType<typeof requestLifecycle> | undefined;
  try {
    const policy = readNodePolicy();
    lifetime = requestLifecycle(res, Date.now() + policy.runTimeoutMs);
    const response = await fetchWithHeaderTimeout(url, { headers }, lifetime.signal, policy.connectTimeoutMs);
    if (!response.ok) {
      await response.text();
      res.status(response.status).json({ error: 'File download failed' });
      return;
    }
    if (!response.body) throw new StreamFailure('STREAM_INCOMPLETE', 'Missing file response');
    for (const header of ['content-type', 'content-disposition']) {
      const value = response.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    // Agent-written files (e.g. HTML/SVG) must never render inline on the API origin.
    if (!response.headers.get('content-disposition')) {
      const segment = new URL(url).pathname.split('/').pop() || 'download';
      let name = segment;
      try { name = decodeURIComponent(segment); } catch { /* keep the encoded segment */ }
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(name)}"`);
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    await pipeline(response.body, res, { signal: lifetime.signal });
  } catch (error) {
    console.error('[download]', error);
    if (!res.headersSent && !res.destroyed) {
      const code = failureCode(error, lifetime?.signal);
      res.status(502).json({ error: error instanceof StreamFailure ? error.message : failureMessage(code, error), code });
    }
    else if (!res.destroyed) res.destroy(error instanceof Error ? error : new Error(String(error)));
  } finally {
    lifetime?.dispose();
  }
}
