import { nanoid } from 'nanoid';
import fetch from 'node-fetch';
import type { Readable } from 'node:stream';
import { directA2AClient } from '../a2a/session-client.js';
import { issueDelegationCapability } from '../orchestrator/delegation-capability.js';
import { readNodePolicy } from '../orchestrator/execution-policy.js';
import { isSessionClosed, type SessionStore } from '../session/session-store.js';
import { abortTimeoutMs, policyRevision, restrictPolicy } from '../utils/execution-policy.js';
import { fetchWithHeaderTimeout } from '../utils/request-lifecycle.js';
import { runnerAuthHeaders } from '../utils/runner-auth.js';
import { consumeSSE, StreamFailure } from '../utils/sse.js';

export interface VoiceAgentBinding {
  userId: string;
  sessionId: string;
  agentId: string;
}

export interface VoiceAgentResult {
  runId: string;
  text: string;
  paused?: boolean;
}

export async function runVoiceAgent(store: SessionStore, binding: VoiceAgentBinding, message: string): Promise<VoiceAgentResult> {
  const session = store.getByAgent(binding.sessionId, binding.agentId);
  if (!session || session.userId !== binding.userId || session.mode !== 'direct'
    || session.legacySharedSession || session.status === 'creating' || isSessionClosed(session)) {
    throw new StreamFailure('SESSION_UNAVAILABLE', '對話不存在或無法使用');
  }
  const policy = readNodePolicy();
  const runId = nanoid();
  const deadlineAt = Date.now() + policy.runTimeoutMs;
  let text = '';
  let resultTooLarge = false;
  let terminal: Record<string, unknown> | undefined;
  let recorded = false;
  let noUsage = false;
  const onEvent = async (event: Record<string, unknown>) => {
    if (event.type === 'session_start' && !session.a2a && typeof event.runId === 'string' && event.policy) {
      const actualPolicy = restrictPolicy(policy, event.policy);
      await store.recordRun(binding.sessionId, event.runId, {
        ...event, agentId: binding.agentId, status: 'running', policy: actualPolicy, policyRevision: policyRevision(actualPolicy),
      });
      recorded = true;
    } else if (event.type === 'turn_start') {
      text = '';
      resultTooLarge = false;
    } else if (event.type === 'text_delta' && typeof event.delta === 'string') {
      if (!resultTooLarge && Buffer.byteLength(text + event.delta) > 6000) {
        text = '';
        resultTooLarge = true;
      } else if (!resultTooLarge) text += event.delta;
    } else if (event.type === 'done' || event.type === 'error') {
      terminal = event;
      const usage = event.usage;
      if (event.type === 'done' && usage && typeof usage === 'object'
        && 'inputTokens' in usage && 'outputTokens' in usage
        && typeof usage.inputTokens === 'number' && typeof usage.outputTokens === 'number') {
        noUsage = usage.inputTokens === 0 && usage.outputTokens === 0;
        if (!session.a2a) await store.updateUsage(binding.sessionId, binding.agentId, {
          inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
        });
      }
    }
  };
  if (session.a2a) {
    await directA2AClient(store).send(session, message, runId, deadlineAt, policy, onEvent, -1, { kind: 'prompt', fileRefs: [] });
  } else {
    if (!session.agentEndpoint) throw new StreamFailure('TARGET_UNAVAILABLE', '代理人服務目前無法連線');
    const signal = AbortSignal.timeout(policy.runTimeoutMs);
    const headers = runnerAuthHeaders({
      'Content-Type': 'application/json',
      'X-Delegation-Capability': issueDelegationCapability({ ...binding, runId, deadlineAt }),
    });
    const base = session.agentEndpoint;
    const body = JSON.stringify({ message, ...binding, runId, traceId: runId, deadlineAt, executionPolicy: policy });
    const dispatch = () => fetchWithHeaderTimeout(`${base}/sessions/${binding.sessionId}/prompt/stream`, {
      method: 'POST', headers, body,
    }, signal, policy.connectTimeoutMs);
    let dispatched = false;
    try {
      dispatched = true;
      let response = await dispatch();
      if (response.status === 404) {
        dispatched = false;
        await response.text();
        const recovery = await fetchWithHeaderTimeout(`${base}/sessions`, {
          method: 'POST', headers, body: JSON.stringify({ sessionId: binding.sessionId, userId: binding.userId, mode: 'direct' }),
        }, signal, policy.connectTimeoutMs);
        if (!recovery.ok) throw new StreamFailure('SESSION_RECOVERY_FAILED', '無法恢復代理人對話');
        await recovery.text();
        dispatched = true;
        response = await dispatch();
      }
      if (!response.ok) {
        dispatched = false;
        throw new StreamFailure(response.status === 409 ? 'SESSION_BUSY' : 'TARGET_ERROR',
          response.status === 409 ? '目前對話正在處理其他任務，請稍後再試' : '代理人未接受任務');
      }
      if (!response.body) throw new StreamFailure('STREAM_INCOMPLETE', '代理人回覆中斷');
      await consumeSSE(response.body as Readable, onEvent);
      dispatched = false;
    } catch (error) {
      if (dispatched) {
        try {
          const response = await fetch(`${base}/sessions/${binding.sessionId}/abort`, {
            method: 'POST', headers, body: JSON.stringify({ ...binding, runId, reason: 'voice-run-failed' }),
            signal: AbortSignal.timeout(abortTimeoutMs(policy)),
          });
          const result: unknown = await response.json();
          if (recorded && response.ok && result && typeof result === 'object' && 'stopped' in result && result.stopped === true) {
            await store.finishRun(binding.sessionId, runId, { status: 'error', errorCode: 'VOICE_RUN_FAILED' });
          }
        } catch (abortError) {
          console.error('[voice] unable to confirm run cancellation', abortError);
        }
      }
      throw error;
    }
    if (recorded && terminal) {
      await store.finishRun(binding.sessionId, runId, terminal.type === 'done' && !noUsage
        ? { status: 'done' }
        : { status: 'error', errorCode: noUsage ? 'LLM_UNAVAILABLE' : String(terminal.code ?? 'MODEL_ERROR') });
    }
  }
  if (terminal?.type === 'error' && terminal.code === 'MODEL_ERROR') {
    throw new StreamFailure('MODEL_ERROR', '目前代理人的模型服務發生錯誤，請檢查模型服務設定');
  }
  if (!terminal || terminal.type !== 'done') throw new StreamFailure('RUN_FAILED', '代理人任務未完成');
  if (noUsage) throw new StreamFailure('LLM_UNAVAILABLE', '代理人模型未回覆');
  if (resultTooLarge) throw new StreamFailure('RESULT_TOO_LARGE', '代理人回覆過長，請查看對話');
  if (terminal.paused === true) return { runId, text: text.trim(), paused: true };
  if (!text.trim()) throw new StreamFailure('EMPTY_RESULT', '代理人未提供可播報的結果');
  return { runId, text: text.trim() };
}
