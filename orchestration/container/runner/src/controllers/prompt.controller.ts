/**
 * Prompt 事件處理 Controller
 *
 * 集中管理 AgentSessionEvent 的分發與 log 輸出。
 * Stream / Sync route 均透過此模組處理事件，不重複實作。
 */

import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import type { AgentToolResult } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { AGENT_ID } from '../config.js';
import { agentLog } from '../logger.js';
import { addUsage, emptyRunUsage, extractText, lastAssistantMessage } from '../utils/content.js';
import { toolFileArtifacts, toolResultPresentations, withoutToolPresentations } from '../utils/tool-presentation.js';

type UsageSnapshot = ReturnType<typeof emptyRunUsage>;
export type PromptModelError = Pick<AssistantMessage, 'stopReason' | 'errorMessage'>;

export function handleEvent(
  event: AgentSessionEvent,
  sessionId: string,
  turnIdx: { v: number },
  toolNames: Map<string, string>,
  usage: UsageSnapshot,
  errorRef: { v?: PromptModelError },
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
      const msg = event.message;
      if (msg.role === 'assistant' || msg.role === 'toolResult') addUsage(usage, msg.usage);
      if (msg.role !== 'assistant') break;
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

    case 'entry_appended':
      if (event.entry.type === 'usage') addUsage(usage, event.entry.usage);
      break;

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
      // 自訂工具可能回傳失敗結果而不 throw；Pi 在該事件會設定 isError=false。
      const details = event.result?.details;
      const isError = event.isError === true || details?.isError === true;
      const rc: AgentToolResult<unknown>['content'] | undefined = event.result?.content;
      const presentations = toolResultPresentations(details, isError);
      const fileArtifacts = isError ? [] : toolFileArtifacts(details);
      const summary = (Array.isArray(rc) ? rc.find(content => content?.type === 'text')?.text ?? '' : '').slice(0, 120);
      agentLog(isError ? 'WARN' : 'INFO', sessionId,
        `tool:end name=${toolName} id=${event.toolCallId.split('|')[0]} isError=${isError}${summary ? ` result="${summary}"` : ''}`);

      send?.({
        type: 'tool_end', toolName, toolCallId: event.toolCallId, isError,
        result: rc,
        details: withoutToolPresentations(details),
        ...(presentations.length ? { presentations } : {}),
        ...(fileArtifacts.length ? { fileArtifacts } : {}),
        runId, sessionId, agentId: AGENT_ID,
      }); break;
    }

    // tool_execution_update: onUpdate() callback 觸發，轉傳工具執行中的即時進度給前台
    case 'tool_execution_update': {
      const { partialResult, toolName, toolCallId } = event;
      const blocks: AgentToolResult<unknown>['content'] | undefined = partialResult?.content;
      if (!Array.isArray(blocks)) break;
      for (const content of blocks) {
        if (content?.type === 'text' && content.text) {
          send?.({ type: 'tool_progress', toolName: toolName ?? toolNames.get(toolCallId) ?? 'tool', toolCallId, text: content.text, sessionId, agentId: AGENT_ID });
        }
      }
      break;
    }

    case 'compaction_start': {
      const { reason } = event;
      agentLog('INFO', sessionId, `compaction:start reason=${reason}`);
      send?.({ type: 'compaction_start', reason, sessionId, agentId: AGENT_ID }); break;
    }

    case 'compaction_end': {
      const { result, errorMessage: errorMsg } = event;
      addUsage(usage, result?.usage);
      agentLog(errorMsg ? 'WARN' : 'INFO', sessionId,
        `compaction:end tokensBefore=${result?.tokensBefore ?? 0}${errorMsg ? ` error=${errorMsg}` : ''}`);
      // NOTE: send is intentionally skipped here.
      // Callers (prompt/stream, compact/stream) compute tokensAfter and send the full event themselves.
      break;
    }

    case 'auto_retry_start':
      agentLog('WARN', sessionId,
        `model:retry attempt=${event.attempt}/${event.maxAttempts} delayMs=${event.delayMs} error="${event.errorMessage ?? ''}"`);
      send?.({
        type: 'model_retry',
        attempt: event.attempt,
        maxAttempts: event.maxAttempts,
        delayMs: event.delayMs,
        message: event.errorMessage,
        sessionId,
        agentId: AGENT_ID,
      });
      break;

    case 'auto_retry_end':
      agentLog(event.success ? 'INFO' : 'ERROR', sessionId,
        `model:retry:end success=${event.success} attempt=${event.attempt} finalError="${event.finalError ?? ''}"`);
      send?.({
        type: 'model_retry_end',
        success: event.success,
        attempt: event.attempt,
        finalError: event.finalError,
        sessionId,
        agentId: AGENT_ID,
      });
      break;

    case 'turn_end':
      send?.({ type: 'turn_end', sessionId, agentId: AGENT_ID, turnIndex: turnIdx.v }); break;

    case 'agent_end': {
      const assistant = lastAssistantMessage(event.messages);
      const willRetry = event.willRetry === true;
      agentLog('INFO', sessionId,
        `agent:end turns=${turnIdx.v} in=${usage.inputTokens} out=${usage.outputTokens} cost=${usage.totalCostUsd.toFixed(6)} willRetry=${willRetry}`);
      agentLog('INFO', sessionId, JSON.stringify({
        event: 'agent_end', turns: turnIdx.v,
        inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
        costUsd: usage.totalCostUsd, willRetry,
        stopReason: assistant?.stopReason,
      }));
      if (willRetry) break;

      const hasModelUsage = event.messages.some(message => message.role === 'assistant'
        && (message.usage?.input || message.usage?.output));
      if (!errorRef.v && !hasModelUsage && !extractText(assistant?.content).trim()) {
        const message = 'AI service returned no usable response. Check model service connectivity and provider logs.';
        errorRef.v = { stopReason: 'error', errorMessage: message };
      }
      break;
    }
  }
}
