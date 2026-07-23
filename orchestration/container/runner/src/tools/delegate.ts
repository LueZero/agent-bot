/**
 * 自訂工具：delegate_agent
 *
 * 將任務委派給其他代理人（A2A）。
 * 透過 setAvailableAgents() 在啟動時注入可委派列表，
 * makeDelegateAgentTool(fromSessionId) 為每個 session 建立帶 closure 的工具實例。
 */
import { nanoid } from 'nanoid';
import { Type } from '@earendil-works/pi-ai';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { ORCHESTRATOR_URL, A2A_SHARED_SECRET, AGENT_ID, DELEGATE_TIMEOUT_MS } from '../config.js';
import { agentLog } from '../logger.js';
import { getSessionAttachments } from '../session-manager.js';
import { normalizeDelegateStatusReport, type DelegateStatusReport } from './delegate-status.js';

// 需要使用者決定時，本回合不得再委派；下一則使用者訊息進入時重置。
const _delegationTurnGates = new Map<string, { agentId: string; report: DelegateStatusReport }>();

export function beginDelegationTurn(sessionId: string): void {
  _delegationTurnGates.delete(sessionId);
}

// ── 可委派代理人清單快取（避免每次 delegate 前都呼叫 /a2a/agents）─────────────
let _agentListCache: Array<{ id: string }> = [];
let _agentListCachedAt = 0;
const AGENT_CACHE_TTL_MS = 60_000;

async function _fetchKnownAgents(): Promise<Array<{ id: string }>> {
  const now = Date.now();
  if (now - _agentListCachedAt < AGENT_CACHE_TTL_MS) return _agentListCache;
  try {
    const resp = await fetch(`${ORCHESTRATOR_URL}/a2a/agents`, {
      headers: A2A_SHARED_SECRET ? { 'X-A2A-Secret': A2A_SHARED_SECRET } : {},
      signal: AbortSignal.timeout(5000),
    });
    if (resp.ok) {
      _agentListCache = (await resp.json()) as Array<{ id: string }>;
      _agentListCachedAt = now;
    }
  } catch { /* network blip — keep stale cache */ }
  return _agentListCache;
}

export interface DelegateAgentInfo {
  id: string;
  name: string;
  description?: string;
}

function buildDelegationPrompt(toAgentId: string, taskPrompt: string): string {
  return `${taskPrompt}\n\n` +
    `[Delegation handoff protocol]\n` +
    `This transport protocol is not part of the task. When work ends, call delegate_status exactly once; a valid report immediately terminates this delegated run:\n` +
    `- success: delegated work is fully complete.\n` +
    `- needs_confirmation: work, a blocker, or a decision remains; explain it in remaining.\n` +
    `Do not report status only in ordinary response text, and do not emit more output or call another tool after delegate_status.`;
}

let _agents: DelegateAgentInfo[] = [];

/** 啟動時由 index.ts 呼叫，注入可委派代理人列表 */
export function setAvailableAgents(agents: DelegateAgentInfo[]): void {
  _agents = agents;
}

export function makeDelegateAgentTool(fromSessionId: string): ToolDefinition {
  const listDesc = _agents.length > 0
    ? `\n\nAvailable agents:\n${_agents.map(a =>
        `  - ${a.id}${a.name !== a.id ? ` (${a.name})` : ''}${a.description ? `: ${a.description}` : ''}`
      ).join('\n')}`
    : '\n\nNo agents are currently available for delegation.';

  return {
    name: 'delegate_agent',
    label: 'Delegate to agent',
    description: `Delegates a task to a selected specialist agent and waits for its result.${listDesc}`,
    parameters: Type.Object({
      toAgentId: Type.String({
        description: `Target agent ID${_agents.length > 0 ? ` (${_agents.map(a => a.id).join('/')})` : ''}.`,
      }),
      prompt: Type.String({ description: 'Self-contained task instructions for the target agent.' }),
      shareFileIds: Type.Optional(Type.Array(Type.String(), {
        description: 'Optional uploaded-file IDs to make available to the target agent.',
      })),
      timeoutMs: Type.Optional(Type.Number({ description: `Timeout in milliseconds. Defaults to ${DELEGATE_TIMEOUT_MS / 1000} seconds.` })),
    }),
    async execute(_toolCallId, params, signal, onUpdate) {
      const p = params as { toAgentId: string; prompt: string; shareFileIds?: string[]; timeoutMs?: number };
      const timeoutMs = p.timeoutMs ?? DELEGATE_TIMEOUT_MS;
      const text = (msg: string) => [{ type: 'text' as const, text: msg }];
      const preview = p.prompt.length > 80 ? p.prompt.slice(0, 80) + '...' : p.prompt;

      const gate = _delegationTurnGates.get(fromSessionId);
      if (gate) {
        agentLog('WARN', fromSessionId,
          `delegate:blocked_by_status previous=${gate.agentId} status=${gate.report.status} next=${p.toAgentId}`);
        return {
          content: text(
            `Cannot delegate to ${p.toAgentId} again in this turn. ` +
            `The previous agent ${gate.agentId} reported ${gate.report.status}: ` +
            `${gate.report.remaining ?? gate.report.summary}. ` +
            'Ask the user whether to continue with the current agent or move to another agent.'
          ),
          details: { isError: true, blockedByDelegateStatus: gate.report },
        };
      }

      // ── Health pre-check：確認 Orchestrator 可達且目標代理人已註冊 ──────────
      const knownAgents = await _fetchKnownAgents();
      if (knownAgents.length > 0 && !knownAgents.some(a => a.id === p.toAgentId)) {
        agentLog('WARN', fromSessionId, `delegate:agent_not_found id=${p.toAgentId} known=[${knownAgents.map(a => a.id).join(',')}]`);
        return { content: text(`Delegation failed: agent "${p.toAgentId}" is unavailable or not registered.`), details: { isError: true } };
      }

      // 每次委派生成唯一 traceId，串接 orchestrator 全鏈 log
      const traceId = nanoid(8);
      agentLog('INFO', fromSessionId, `delegate:start to=${p.toAgentId} traceId=${traceId} prompt="${preview}"`);

      // 自動帶入當前 session 的附件 fileId
      const sessionAttachments = getSessionAttachments(fromSessionId);
      const storedFileIds = sessionAttachments.map(a => a.fileId).filter(Boolean);
      const mergedFileIds = [...new Set([...(p.shareFileIds ?? []), ...storedFileIds])];

      try {
        // ── 使用 SSE 串流端點，即時轉傳子代理人的思考與工具進度 ────────────────
        const resp = await fetch(`${ORCHESTRATOR_URL}/a2a/call/stream`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(A2A_SHARED_SECRET ? { 'X-A2A-Secret': A2A_SHARED_SECRET } : {}),
          },
          body: JSON.stringify({
            fromAgentId: AGENT_ID,
            fromSessionId,
            toAgentId: p.toAgentId,
            prompt: buildDelegationPrompt(p.toAgentId, p.prompt),
            shareFileIds: mergedFileIds.length > 0 ? mergedFileIds : undefined,
            waitForResult: true,
            timeoutMs,
            traceId,
          }),
          // 同時使用 framework signal（使用者主動取消）和獨立 timeout signal，
          // 任一觸發都中止連線，避免 signal 無 timeout 時永久掛起
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
            : AbortSignal.timeout(timeoutMs),
        });

        if (!resp.ok || !resp.body) {
          const body = await resp.text().catch(() => '');
          agentLog('WARN', fromSessionId, `delegate:fail to=${p.toAgentId} http=${resp.status}`);
          return { content: text(`Delegation failed: HTTP ${resp.status} — ${body}`), details: { isError: true } };
        }

        // ── 解析 SSE 串流，把子代理人事件轉為 onUpdate 進度 ───────────────────
        const textParts: string[] = [];
        let usageData: any;
        let delegationPaused: { reason: string; instruction?: string } | null = null;
        let delegationError: string | null = null; // 記錄 delegation_error/agent_error/error 訊息
        let delegateStatus: DelegateStatusReport | null = null;
        let toolCallAfterDelegateStatus = false;

        // 統一使用 Node.js Readable 路徑，消除雙路 reader 邏輯。
        // 原始的「先嘗試 getReader() 再 fallback Readable.fromWeb()」有潛在無限迴圈：
        //   Readable.fromWeb() 回傳的 Node.js Readable 也有 .read() 方法（同步，回傳 Buffer|null），
        //   typeof reader.read === 'function' 為 true → 誤進 Web ReadableStream 分支 →
        //   await reader.read() 回傳 Buffer（無 done/value 欄位）→ done=undefined → 無窮迴圈。
        // 與 a2a-router.ts callStream 保持一致的實作模式。
        const { Readable: _SSEReadable } = await import('stream');
        const _sseStream = typeof (resp.body as any).pipe === 'function'
          ? resp.body as unknown as NodeJS.ReadableStream
          : _SSEReadable.fromWeb(resp.body as any);

        let _sseBuf = '';
        await new Promise<void>((resolve, reject) => {
          _sseStream.on('data', (chunk: Buffer | string) => {
            _sseBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
            const lines = _sseBuf.split('\n');
            _sseBuf = lines.pop() ?? '';
            for (const line of lines) {
              if (!line.startsWith('data: ')) continue;
              try {
                const evt = JSON.parse(line.slice(6)) as Record<string, unknown>;
                if (evt.type === 'tool_start') {
                  if (delegateStatus && evt.toolName !== 'delegate_status') toolCallAfterDelegateStatus = true;
                }
                if (evt.type === 'tool_end' && evt.toolName === 'delegate_status' && evt.isError !== true) {
                  const report = (evt.details as any)?.delegateStatus as Parameters<typeof normalizeDelegateStatusReport>[0] | undefined;
                  // First valid handoff wins. This also protects a newer parent
                  // from an older delegated runner that repeats the status call.
                  if (report && !delegateStatus) delegateStatus = normalizeDelegateStatusReport(report);
                }
                // Ignore stray model text after an accepted handoff. New runners
                // terminate immediately; this branch covers rolling upgrades.
                if (!(delegateStatus && evt.type === 'text_delta')) {
                  _handleDelegateEvent(evt, p.toAgentId, textParts, onUpdate);
                }
                if (evt.type === 'done') {
                  usageData = (evt as any).usage;
                  if ((evt as any).paused === true) {
                    delegationPaused = {
                      reason: String((evt as any).continuation?.reason ?? (evt as any).taskBudget?.stopReason ?? 'policy_pause'),
                      instruction: (evt as any).continuation?.instruction,
                    };
                  }
                }
                if (evt.type === 'delegation_error' || evt.type === 'agent_error' || evt.type === 'error') {
                  delegationError = String(evt.message ?? evt.errorMessage ?? 'Unknown error');
                }
              } catch { /* skip malformed */ }
            }
          });
          _sseStream.on('end', resolve);
          _sseStream.on('error', reject);
        });

        // 若收到 delegation_error，明確回傳錯誤（isError: true）讓主執行器知道委派失敗
        const result = textParts.join('');
        if (delegationError !== null) {
          agentLog('ERROR', fromSessionId, `delegate:error to=${p.toAgentId} traceId=${traceId} error="${delegationError}"`);
          // 若對話已有部分結果，附帶回傳；否則單純回傳錯誤
          const partialNote = result.trim() ? `\n\nPartial result: ${result}` : '';
          return { content: text(`Delegation failed: ${delegationError}${partialNote}`), details: { isError: true } };
        }
        if (!result.trim() && !delegationPaused && !delegateStatus) {
          agentLog('WARN', fromSessionId, `delegate:empty to=${p.toAgentId}`);
          return { content: text('(The delegated agent returned no response content.)'), details: { isError: false } };
        }
        // delegateStatus 在 SSE data callback 中賦值；建立明確快照供 TS 控制流分析。
        const pausedSnapshot = delegationPaused as { reason: string; instruction?: string } | null;
        const submittedDelegateStatus = (delegateStatus ?? (pausedSnapshot ? {
          status: 'needs_confirmation',
          summary: `${p.toAgentId} saved its current progress and paused due to execution policy.`,
          remaining: `Resume the original delegated work in the same session (reason: ${pausedSnapshot.reason}).`,
        } : {
          status: 'needs_confirmation',
          summary: `${p.toAgentId} returned work output but did not submit a valid delegation status.`,
          remaining: 'The original delegated agent must submit a valid structured report through delegate_status.',
        })) as DelegateStatusReport;
        const finalDelegateStatus = submittedDelegateStatus
          ? normalizeDelegateStatusReport(submittedDelegateStatus)
          : null;
        if (finalDelegateStatus && toolCallAfterDelegateStatus) {
          finalDelegateStatus.status = 'needs_confirmation';
          finalDelegateStatus.remaining = 'Another tool was called after delegate_status, so the submitted status was not the final handoff.';
        }
        if (finalDelegateStatus && finalDelegateStatus.status === 'needs_confirmation') {
          _delegationTurnGates.set(fromSessionId, { agentId: p.toAgentId, report: finalDelegateStatus });
          return {
            content: text(
              `${result}\n\n---\n` +
              `[Delegation status: confirmation required]\n` +
              `Completed: ${finalDelegateStatus.summary}\n` +
              `Remaining: ${finalDelegateStatus.remaining ?? 'Not provided'}\n` +
              `Ask the user whether to continue with this agent, move to another agent, or stop. Do not call delegate_agent again in this turn.`
            ),
            details: { delegationStatus: finalDelegateStatus, requiresMainDecision: true },
          };
        }
        const resultPreview = result.slice(0, 120);
        agentLog('INFO', fromSessionId,
          `delegate:done to=${p.toAgentId} traceId=${traceId} in=${usageData?.inputTokens ?? '-'} out=${usageData?.outputTokens ?? '-'} cost=${usageData?.totalCostUsd?.toFixed(6) ?? '-'} result="${resultPreview}${result.length > 120 ? '...' : ''}"`);
        return {
          content: text(result),
          details: finalDelegateStatus
            ? { delegationStatus: finalDelegateStatus, requiresMainDecision: false }
            : {},
        };
      } catch (err: any) {
        agentLog('ERROR', fromSessionId, `delegate:exception to=${p.toAgentId} traceId=${traceId} err=${err.message}`);
        return { content: text(`Delegation exception: ${err.message}`), details: { isError: true } };
      }
    },
  };
}

/** 將子代理人 SSE 事件轉為 onUpdate 進度文字（僅顯示有意義的事件）*/
function _handleDelegateEvent(
  evt: Record<string, unknown>,
  agentId: string,
  textParts: string[],
  onUpdate?: (result: any) => void,
): void {
  const tag = `[${agentId}]`;
  switch (evt.type) {
    case 'delegation_start':
      onUpdate?.({ content: [{ type: 'text', text: 'Starting...' }] });
      break;
    case 'thinking_start':
      onUpdate?.({ content: [{ type: 'text', text: '💭 Thinking...' }] });
      break;
    case 'tool_start':
      onUpdate?.({ content: [{ type: 'text', text: `🔧 ${evt.toolName}` }] });
      break;
    case 'tool_end': {
      const status = evt.isError ? '❌' : '✓';
      onUpdate?.({ content: [{ type: 'text', text: `${status} ${evt.toolName}` }] });
      break;
    }
    case 'text_delta':
      if (typeof evt.delta === 'string') {
        textParts.push(evt.delta);
        // 只傳最近 400 字元作為即時預覽（非完整累積），避免 React state 爆炸造成頁面無法滾動
        // 最終完整結果由 execute() 回傳的 content 呈現，這裡只是進度提示
        const _full = textParts.join('');
        const _preview = _full.length > 400 ? '…' + _full.slice(-400) : _full;
        onUpdate?.({ content: [{ type: 'text', text: _preview }] });
      }
      break;
    case 'delegation_end':
      // text_delta 通常已有完整內容；只在沒有 delta 時採用最終 result，避免重複內容。
      if (textParts.length === 0 && typeof evt.result === 'string') textParts.push(evt.result);
      break;
    case 'delegation_error':
    case 'agent_error':
    case 'error':
      onUpdate?.({ content: [{ type: 'text', text: `⚠️ ${evt.message ?? evt.errorMessage ?? 'Unknown error'}` }] });
      break;
  }
}
