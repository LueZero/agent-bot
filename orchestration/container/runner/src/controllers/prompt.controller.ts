/**
 * Prompt 事件處理 Controller
 *
 * 集中管理 AgentSessionEvent 的分發與 log 輸出。
 * Stream / Sync route 均透過此模組處理事件，不重複實作。
 */

import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { AGENT_ID } from '../config.js';
import { agentLog } from '../logger.js';
import { sumUsage, lastAssistantMessage, hasAssistantText } from '../utils/content.js';
import { toolResultPresentations, withoutToolPresentations } from '../utils/tool-presentation.js';

export type UsageSnapshot = ReturnType<typeof sumUsage>;

export function handleEvent(
  event: AgentSessionEvent,
  sessionId: string,
  turnIdx: { v: number },
  toolNames: Map<string, string>,
  usageRef: { v: UsageSnapshot },
  errorRef: { v?: any },
  send?: (data: object) => void,
  runId = sessionId,
): void {
  switch (event.type) {
    case 'agent_start':
      send?.({ type: 'agent_start', sessionId, agentId: AGENT_ID }); break;

    case 'turn_start':
      turnIdx.v++;
      agentLog('INFO', sessionId, `turn:start #${turnIdx.v}`);
      send?.({ type: 'turn_start', sessionId, agentId: AGENT_ID, turnIndex: turnIdx.v }); break;

    case 'message_update': {
      const ae = event.assistantMessageEvent;
      const contentIndex = 'contentIndex' in ae ? ae.contentIndex : undefined;
      const blockId = contentIndex === undefined
        ? undefined
        : `${runId}:${turnIdx.v}:${contentIndex}`;
      switch (ae.type) {
        case 'text_delta':     send?.({ type: 'text_delta',     delta: ae.delta, contentIndex, blockId, runId, sessionId, agentId: AGENT_ID }); break;
        case 'thinking_delta': send?.({ type: 'thinking_delta', delta: ae.delta, contentIndex, blockId, runId, sessionId, agentId: AGENT_ID }); break;
        case 'text_start':     send?.({ type: 'text_start',     contentIndex, blockId, runId, sessionId, agentId: AGENT_ID }); break;
        case 'text_end':       send?.({ type: 'text_end',       contentIndex, blockId, runId, sessionId, agentId: AGENT_ID }); break;
        case 'thinking_start':
          agentLog('INFO', sessionId, 'think:start');
          send?.({ type: 'thinking_start', contentIndex, blockId, runId, sessionId, agentId: AGENT_ID }); break;
        case 'thinking_end':
          agentLog('INFO', sessionId, 'think:end');
          send?.({ type: 'thinking_end', contentIndex, blockId, runId, sessionId, agentId: AGENT_ID }); break;
      }
      break;
    }

    case 'message_end': {
      const msg = (event as any).message;
      if (msg?.role !== 'assistant') break;
      if (msg.stopReason === 'error' || msg.stopReason === 'aborted' || msg.errorMessage) {
        // Not terminal yet: pi may auto-retry or compact-and-retry after this. The route
        // reports the final outcome once session.prompt() resolves.
        errorRef.v = msg;
        agentLog(msg.stopReason === 'aborted' ? 'WARN' : 'ERROR', sessionId,
          `model:${msg.stopReason ?? 'error'} ${msg.errorMessage ?? 'Unknown model error'}`);
      } else if (errorRef.v) {
        agentLog('INFO', sessionId, 'model:recovered after earlier error');
        errorRef.v = undefined;
      }
      break;
    }

    case 'tool_execution_start': {
      toolNames.set(event.toolCallId, event.toolName);
      const shortId = event.toolCallId.split('|')[0];
      const argsStr = JSON.stringify(event.args ?? {});
      agentLog('INFO', sessionId, `tool:start name=${event.toolName} id=${shortId} args=${argsStr.length > 400 ? argsStr.slice(0, 400) + '...' : argsStr}`);
      send?.({ type: 'tool_start', toolName: event.toolName, toolCallId: event.toolCallId, args: event.args, runId, sessionId, agentId: AGENT_ID }); break;
    }

    case 'tool_execution_end': {
      const toolName = toolNames.get(event.toolCallId) ?? event.toolCallId;
      toolNames.delete(event.toolCallId);
      // isError 是 Pi SDK event 的頂層欄位，不在 event.result 裡
      // Pi 的 createErrorToolResult() 建出的 result 沒有 .isError，但事件本身有 .isError = true
      // 備用 event.result?.details?.isError 相容自訂工具（它們用 details.isError）
      const details = event.result?.details;
      const isError = event.isError ?? details?.isError ?? false;
      const rc      = event.result?.content;
      const presentations = toolResultPresentations(details, isError || details?.isError === true);
      const summary = Array.isArray(rc) ? (rc.find((c: any) => c?.type === 'text')?.text ?? '').slice(0, 120) : '';
      agentLog(isError ? 'WARN' : 'INFO', sessionId,
        `tool:end name=${toolName} id=${event.toolCallId.split('|')[0]} isError=${isError}${summary ? ` result="${summary}"` : ''}`);

      send?.({
        type: 'tool_end', toolName, toolCallId: event.toolCallId, isError,
        result: rc,
        details: withoutToolPresentations(details),
        ...(presentations.length ? { presentations } : {}),
        runId, sessionId, agentId: AGENT_ID,
      }); break;
    }

    // tool_execution_update: onUpdate() callback 觸發，轉傳工具執行中的即時進度給前台
    case 'tool_execution_update': {
      const partialResult = (event as any).partialResult;
      const toolName = (event as any).toolName ?? toolNames.get((event as any).toolCallId) ?? 'tool';
      if (!partialResult?.content) break;
      const texts: string[] = Array.isArray(partialResult.content)
        ? partialResult.content.filter((c: any) => c?.type === 'text').map((c: any) => c.text as string)
        : [];
      for (const text of texts) {
        if (text) {
          send?.({ type: 'tool_progress', toolName, toolCallId: (event as any).toolCallId, text, sessionId, agentId: AGENT_ID });
        }
      }
      break;
    }

    case 'compaction_start': {
      const reason = (event as any).reason ?? 'manual';
      agentLog('INFO', sessionId, `compaction:start reason=${reason}`);
      send?.({ type: 'compaction_start', reason, sessionId, agentId: AGENT_ID }); break;
    }

    case 'compaction_end': {
      const result = (event as any).result;
      const errorMsg = (event as any).errorMessage as string | undefined;
      agentLog(errorMsg ? 'WARN' : 'INFO', sessionId,
        `compaction:end tokensBefore=${result?.tokensBefore ?? 0}${errorMsg ? ` error=${errorMsg}` : ''}`);
      // NOTE: send is intentionally skipped here.
      // Callers (prompt/stream, compact/stream) compute tokensAfter and send the full event themselves.
      break;
    }

    case 'auto_retry_start':
      agentLog('WARN', sessionId,
        `model:retry attempt=${(event as any).attempt}/${(event as any).maxAttempts} delayMs=${(event as any).delayMs} error="${(event as any).errorMessage ?? ''}"`);
      send?.({
        type: 'model_retry',
        attempt: (event as any).attempt,
        maxAttempts: (event as any).maxAttempts,
        delayMs: (event as any).delayMs,
        message: (event as any).errorMessage,
        sessionId,
        agentId: AGENT_ID,
      });
      break;

    case 'auto_retry_end':
      agentLog((event as any).success ? 'INFO' : 'ERROR', sessionId,
        `model:retry:end success=${(event as any).success} attempt=${(event as any).attempt} finalError="${(event as any).finalError ?? ''}"`);
      send?.({
        type: 'model_retry_end',
        success: (event as any).success,
        attempt: (event as any).attempt,
        finalError: (event as any).finalError,
        sessionId,
        agentId: AGENT_ID,
      });
      break;

    case 'turn_end':
      send?.({ type: 'turn_end', sessionId, agentId: AGENT_ID, turnIndex: turnIdx.v }); break;

    case 'agent_end': {
      const messages = (event as any).messages ?? [];
      const assistant = lastAssistantMessage(messages);
      const errorAssistant = errorRef.v;
      usageRef.v = sumUsage(messages);
      const willRetry = (event as any).willRetry === true;
      agentLog('INFO', sessionId,
        `agent:end turns=${turnIdx.v} in=${usageRef.v.inputTokens} out=${usageRef.v.outputTokens} cost=${usageRef.v.totalCostUsd.toFixed(6)} willRetry=${willRetry}`);
      agentLog('INFO', sessionId, JSON.stringify({
        event: 'agent_end', turns: turnIdx.v,
        inputTokens: usageRef.v.inputTokens, outputTokens: usageRef.v.outputTokens,
        costUsd: usageRef.v.totalCostUsd, willRetry,
        stopReason: assistant?.stopReason,
      }));
      if (willRetry) break;

      if (!errorAssistant && (usageRef.v.inputTokens === 0 && usageRef.v.outputTokens === 0) && !hasAssistantText(assistant)) {
        const message = 'AI service returned no usable response. Check model service connectivity and provider logs.';
        errorRef.v = { stopReason: 'error', errorMessage: message } as any;
      }
      break;
    }
  }
}
