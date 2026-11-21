/**
 * 自訂工具：delegate_agent / delegate_parallel
 *
 * 將任務委派給其他代理人（A2A）。delegate_parallel 在單次工具呼叫中同時派出多個不同代理人；
 * 實際平行上限由 Orchestrator 依 agent.json 的 delegation.maxParallel 強制執行。
 */
import { nanoid } from 'nanoid';
import { Readable } from 'stream';
import { StringDecoder } from 'string_decoder';
import { Type } from '@earendil-works/pi-ai';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { ORCHESTRATOR_URL, AGENT_ID } from '../config.js';
import { abortTimeoutMs, failureCode, failureMessage, timeoutSignal } from '../utils/execution-policy.js';
import { agentLog } from '../logger.js';
import { getSessionAttachments, setSessionAttachments } from '../session-manager.js';
import { getPromptExecution } from '../services/prompt-execution.service.js';
import { normalizeDelegateStatusReport, type DelegateStatusReport } from './delegate-status.js';

// 需要使用者決定時，本回合不得再委派；下一則使用者訊息進入時重置。
const _delegationTurnGates = new Map<string, { agentId: string; report: DelegateStatusReport }>();

export function beginDelegationTurn(sessionId: string): void {
  _delegationTurnGates.delete(sessionId);
}

function buildDelegationPrompt(taskPrompt: string): string {
  // Child sessions are reused per parent+target, so an interrupted earlier task may still be in history.
  return `[New delegated task — supersedes any earlier unfinished or interrupted task in this session; do not resume earlier work unless asked below]\n\n` +
    `${taskPrompt}\n\n` +
    `[Delegation handoff protocol]\n` +
    `This transport protocol is not part of the task. When work ends, call delegate_status exactly once; a valid report immediately terminates this delegated run:\n` +
    `- success: delegated work is fully complete.\n` +
    `- needs_confirmation: work, a blocker, or a decision remains; explain it in remaining.\n` +
    `If you created files the caller should receive, list them in delegate_status.artifacts; unlisted files stay in your workspace and are not delivered.\n` +
    `Do not report status only in ordinary response text, and do not emit more output or call another tool after delegate_status.`;
}

const text = (msg: string) => [{ type: 'text' as const, text: msg }];

function blockedByTurnGate(fromSessionId: string, nextTarget: string) {
  const gate = _delegationTurnGates.get(fromSessionId);
  if (!gate) return undefined;
  agentLog('WARN', fromSessionId,
    `delegate:blocked_by_status previous=${gate.agentId} status=${gate.report.status} next=${nextTarget}`);
  return {
    content: text(
      `Cannot delegate to ${nextTarget} again in this turn. ` +
      `The previous agent ${gate.agentId} reported ${gate.report.status}: ` +
      `${gate.report.remaining ?? gate.report.summary}. ` +
      'Ask the user whether to continue with the current agent or move to another agent.'
    ),
    details: { isError: true, blockedByDelegateStatus: gate.report },
  };
}

type DelegationOutcome =
  | { kind: 'error'; toAgentId: string; message: string }
  | { kind: 'empty'; toAgentId: string }
  | { kind: 'completed'; toAgentId: string; result: string; report: DelegateStatusReport };

interface DelegationRequest {
  fromSessionId: string;
  capability: string;
  toAgentId: string;
  prompt: string;
  shareFileIds?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress: (progress: string) => void;
}

/** Run one A2A delegation over the Orchestrator SSE endpoint. Never throws. */
async function runDelegation(req: DelegationRequest): Promise<DelegationOutcome> {
  const { fromSessionId, toAgentId, timeoutMs } = req;
  const preview = req.prompt.length > 80 ? req.prompt.slice(0, 80) + '...' : req.prompt;
  // 每次委派生成唯一 traceId，串接 orchestrator 全鏈 log
  const traceId = nanoid(8);
  const parentExecution = getPromptExecution(fromSessionId);
  if (!parentExecution || parentExecution.abortReason) return { kind: 'error', toAgentId, message: 'Delegation requires an active owning Run.' };
  const policy = parentExecution.record.policy;
  const effectiveTimeout = Math.min(timeoutMs ?? policy.delegationTimeoutMs, policy.delegationTimeoutMs, parentExecution.record.deadlineAt - Date.now() - abortTimeoutMs(policy, 2));
  if (!Number.isInteger(effectiveTimeout) || effectiveTimeout < 1) {
    return { kind: 'error', toAgentId, message: 'Delegation has no remaining execution budget, or timeoutMs is invalid.' };
  }
  const runId = nanoid();
  const deadlineAt = Date.now() + effectiveTimeout;
  agentLog('INFO', fromSessionId, `delegate:start to=${toAgentId} traceId=${traceId} prompt="${preview}"`);

  // 自動帶入當前 session 的附件 fileId
  const storedFileIds = getSessionAttachments(fromSessionId).map(a => a.fileId).filter(Boolean);
  const mergedFileIds = [...new Set([...(req.shareFileIds ?? []), ...storedFileIds])];

  const lifetime = timeoutSignal(effectiveTimeout, req.signal, 'TIMEOUT');
  const connection = timeoutSignal(policy.connectTimeoutMs, lifetime.signal);
  try {
    // ── 使用 SSE 串流端點，即時轉傳子代理人的思考與工具進度 ────────────────
    const resp = await fetch(`${ORCHESTRATOR_URL}/a2a/call/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Delegation-Capability': req.capability,
      },
      body: JSON.stringify({
        fromAgentId: AGENT_ID,
        fromSessionId,
        toAgentId,
        prompt: buildDelegationPrompt(req.prompt),
        shareFileIds: mergedFileIds.length > 0 ? mergedFileIds : undefined,
        waitForResult: true,
        timeoutMs: effectiveTimeout,
        deadlineAt, runId, parentRunId: parentExecution?.record.runId,
        traceId,
        executionPolicy: policy,
      }),
      // 同時使用 framework signal（使用者主動取消）和獨立 timeout signal，
      // 任一觸發都中止連線，避免 signal 無 timeout 時永久掛起
      signal: connection.signal,
    });
    connection.dispose();

    if (!resp.ok || !resp.body) {
      const body = await resp.text().catch(() => '');
      agentLog('WARN', fromSessionId, `delegate:fail to=${toAgentId} http=${resp.status}`);
      return { kind: 'error', toAgentId, message: `Delegation failed: HTTP ${resp.status} — ${body}` };
    }

    // ── 解析 SSE 串流，把子代理人事件轉為進度 ───────────────────────────────
    const textParts: string[] = [];
    const progress = new DelegateProgress(req.onProgress);
    const toolArgs = new Map<string, unknown>();
    let usageData: any;
    let delegationPaused: { reason: string; instruction?: string } | null = null;
    let delegationError: string | null = null; // 記錄 delegation_error/error 訊息
    let delegateStatus: DelegateStatusReport | null = null;
    let toolCallAfterDelegateStatus = false;
    let terminalReceived = false;
    let undeliveredFiles: string[] = [];

    const sseStream = Readable.fromWeb(resp.body as import('node:stream/web').ReadableStream<Uint8Array>);

    let sseBuf = '';
    const sseDecoder = new StringDecoder('utf8');
    for await (const chunk of sseStream) {
        sseBuf += typeof chunk === 'string' ? chunk : sseDecoder.write(chunk);
        if (sseBuf.length > 8 * 1024 * 1024) throw new Error('STREAM_INVALID: event exceeds 8 MB');
        const lines = sseBuf.split('\n');
        sseBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
            const evt = JSON.parse(line.slice(6)) as Record<string, unknown>;
            if (evt.type === 'delegation_end') {
              terminalReceived = true;
              if (Array.isArray(evt.artifacts)) {
                const artifacts = evt.artifacts as Array<{ fileId: string; containerPath: string; originalName: string; mimeType: string }>;
                setSessionAttachments(fromSessionId, [...getSessionAttachments(fromSessionId), ...artifacts]);
              }
              if (Array.isArray(evt.undeliveredFiles)) {
                undeliveredFiles = evt.undeliveredFiles.filter((item): item is string => typeof item === 'string').slice(0, 20);
              }
            }
            if (evt.type === 'tool_start') {
              if (delegateStatus && evt.toolName !== 'delegate_status') toolCallAfterDelegateStatus = true;
            }
            if (evt.type === 'tool_end' && evt.toolName === 'delegate_status' && evt.isError !== true) {
              const report = (evt.details as any)?.delegateStatus as Parameters<typeof normalizeDelegateStatusReport>[0] | undefined;
              // First valid handoff wins. This also protects a newer parent
              // from an older delegated runner that repeats the status call.
              if (report && !delegateStatus) delegateStatus = normalizeDelegateStatusReport(report);
            }
            // Ignore stray model text after an accepted handoff (e.g. a remote
            // node on an older runner that does not terminate immediately).
            if (!(delegateStatus && evt.type === 'text_delta')) {
              handleDelegateEvent(evt, textParts, progress, toolArgs);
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
            if (evt.type === 'delegation_error' || evt.type === 'error') {
              const message = String(evt.message ?? evt.errorMessage ?? 'Unknown error');
              const code = evt.code ?? evt.errorCode;
              delegationError = typeof code === 'string' && code && !message.startsWith(code) ? `${code}: ${message}` : message;
            }
        }
    }
    sseBuf += sseDecoder.end();
    if (sseBuf.trim()) throw new Error('STREAM_INCOMPLETE: truncated event frame');

    const result = textParts.join('');
    if (delegationError !== null) {
      agentLog('ERROR', fromSessionId, `delegate:error to=${toAgentId} traceId=${traceId} error="${delegationError}"`);
      const partialNote = result.trim() ? `\n\nPartial result: ${result}` : '';
      return { kind: 'error', toAgentId, message: `Delegation failed: ${delegationError}${partialNote}` };
    }
    if (!terminalReceived) {
      return { kind: 'error', toAgentId, message: 'STREAM_INCOMPLETE: delegation stream ended before its final handoff. Check run state before continuing.' };
    }
    if (!result.trim() && !delegationPaused && !delegateStatus) {
      agentLog('WARN', fromSessionId, `delegate:empty to=${toAgentId}`);
      return { kind: 'completed', toAgentId, result, report: {
        status: 'needs_confirmation', summary: `${toAgentId} returned no usable handoff.`,
        remaining: 'Confirm the target run state before requesting continuation.',
      } };
    }
    // delegateStatus 在 SSE data callback 中賦值；建立明確快照供 TS 控制流分析。
    const pausedSnapshot = delegationPaused as { reason: string; instruction?: string } | null;
    const report = normalizeDelegateStatusReport((delegateStatus ?? (pausedSnapshot ? {
      status: 'needs_confirmation',
      summary: `${toAgentId} saved its current progress and paused due to execution policy.`,
      remaining: `Resume the original delegated work in the same session (reason: ${pausedSnapshot.reason}).`,
    } : {
      status: 'needs_confirmation',
      summary: `${toAgentId} returned work output but did not submit a valid delegation status.`,
      remaining: 'The original delegated agent must submit a valid structured report through delegate_status.',
    })) as DelegateStatusReport);
    if (toolCallAfterDelegateStatus) {
      report.status = 'needs_confirmation';
      report.remaining = 'Another tool was called after delegate_status, so the submitted status was not the final handoff.';
    }
    if (report.status === 'success') {
      const resultPreview = result.slice(0, 120);
      agentLog('INFO', fromSessionId,
        `delegate:done to=${toAgentId} traceId=${traceId} in=${usageData?.inputTokens ?? '-'} out=${usageData?.outputTokens ?? '-'} cost=${usageData?.totalCostUsd?.toFixed(6) ?? '-'} result="${resultPreview}${result.length > 120 ? '...' : ''}"`);
    } else {
      agentLog('INFO', fromSessionId, `delegate:needs_confirmation to=${toAgentId} traceId=${traceId}`);
    }
    // A status-only handoff is still a result; never hand the parent an empty tool output.
    // The success summary is often the actual answer, so keep it even when progress text exists.
    const statusLine = `[${toAgentId} reported ${report.status}] ${report.summary}`;
    const handoff = !result.trim() ? statusLine
      : delegateStatus && report.status === 'success' ? `${result.trimEnd()}\n\n${statusLine}` : result;
    // Files the child changed without listing them in delegate_status.artifacts stay in its workspace.
    const undeliveredNote = undeliveredFiles.length
      ? `\n\n[Not delivered] ${toAgentId} changed these workspace files but did not list them in delegate_status.artifacts, `
        + `so they were not delivered to you: ${undeliveredFiles.join(', ')}. If you need them, delegate again and ask it to list them as artifacts.`
      : '';
    return { kind: 'completed', toAgentId, result: handoff + undeliveredNote, report };
  } catch (err: any) {
    const code = failureCode(err, lifetime.signal);
    const message = /^STREAM_[A-Z_]+:/.test(String(err?.message)) ? String(err.message) : `${code}: ${failureMessage(code, err)}`;
    agentLog('ERROR', fromSessionId, `delegate:exception to=${toAgentId} traceId=${traceId} code=${code} err=${err?.message}`);
    return { kind: 'error', toAgentId, message: `Delegation failed: ${message}` };
  } finally {
    connection.dispose();
    lifetime.dispose();
  }
}

export function makeDelegateAgentTool(
  fromSessionId: string,
  getCapability: () => string | undefined,
): ToolDefinition {
  return {
    name: 'delegate_agent',
    label: 'Delegate to agent',
    description: 'Delegate a task to a selected specialist and wait for its result. Use list_agents to discover current targets when available.',
    executionMode: 'sequential',
    parameters: Type.Object({
      toAgentId: Type.String({
        description: 'Exact target agent ID, including any project prefix returned by list_agents.',
      }),
      prompt: Type.String({ description: 'Self-contained task instructions for the target agent.' }),
      shareFileIds: Type.Optional(Type.Array(Type.String(), {
        description: 'Optional uploaded-file IDs (or their /shared/... read_shared_file paths) to make available to the target agent.',
      })),
      timeoutMs: Type.Optional(Type.Number({ description: 'Optional shorter timeout in milliseconds; bounded by the active execution policy and parent deadline.' })),
    }),
    async execute(_toolCallId, params, signal, onUpdate) {
      const p = params as { toAgentId: string; prompt: string; shareFileIds?: string[]; timeoutMs?: number };

      const blocked = blockedByTurnGate(fromSessionId, p.toAgentId);
      if (blocked) return blocked;
      const capability = getCapability();
      if (!capability) {
        return { content: text('Delegation is unavailable for this session.'), details: { isError: true } };
      }

      const outcome = await runDelegation({
        fromSessionId,
        capability,
        toAgentId: p.toAgentId,
        prompt: p.prompt,
        shareFileIds: p.shareFileIds,
        timeoutMs: p.timeoutMs,
        signal,
        onProgress: progress => onUpdate?.({ content: text(progress), details: {} }),
      });

      if (outcome.kind === 'error') {
        _delegationTurnGates.set(fromSessionId, { agentId: p.toAgentId, report: {
          status: 'needs_confirmation', summary: outcome.message,
          remaining: 'Confirm the failed run state with the user before retrying; prior side effects may already have occurred.',
        } });
        return { content: text(outcome.message), details: { isError: true, requiresMainDecision: true } };
      }
      if (outcome.kind === 'empty') {
        return { content: text('(The delegated agent returned no response content.)'), details: { isError: false } };
      }
      const { result, report } = outcome;
      if (report.status === 'needs_confirmation') {
        _delegationTurnGates.set(fromSessionId, { agentId: p.toAgentId, report });
        return {
          content: text(
            `${result}\n\n---\n` +
            `[Delegation status: confirmation required]\n` +
            `Completed: ${report.summary}\n` +
            `Remaining: ${report.remaining ?? 'Not provided'}\n` +
            `Ask the user whether to continue with this agent, move to another agent, or stop. Do not delegate again in this turn.`
          ),
          details: { delegationStatus: report, requiresMainDecision: true },
        };
      }
      return {
        content: text(result),
        details: { delegationStatus: report, requiresMainDecision: false },
      };
    },
  };
}

type ParallelTask = { toAgentId: string; prompt: string; shareFileIds?: string[] };
type ParallelTaskStatus = 'success' | 'needs_confirmation' | 'error' | 'empty';

const PARALLEL_STATUS_LABEL: Record<ParallelTaskStatus, string> = {
  success: 'completed',
  needs_confirmation: 'needs confirmation',
  error: 'failed',
  empty: 'no content',
};

function parallelStatus(outcome: DelegationOutcome): ParallelTaskStatus {
  if (outcome.kind === 'completed') return outcome.report.status;
  return outcome.kind;
}

/** Last non-empty line of a progress preview, kept short for the combined view. */
function progressLine(progress: string): string {
  const line = progress.split('\n').map(part => part.trim()).filter(Boolean).at(-1) ?? '';
  return line.length > 160 ? '…' + line.slice(-160) : line;
}

export function makeDelegateParallelTool(
  fromSessionId: string,
  getCapability: () => string | undefined,
  maxParallel: number,
): ToolDefinition {
  return {
    name: 'delegate_parallel',
    label: 'Delegate to agents in parallel',
    description:
      `Run 2-${maxParallel} independent tasks on different specialists at the same time and wait for all results. ` +
      'Use only when no task depends on another task\'s result; use delegate_agent for a single target or dependent steps.',
    // The batch itself is the unit of parallelism; never run two batches concurrently.
    executionMode: 'sequential',
    parameters: Type.Object({
      tasks: Type.Array(Type.Object({
        toAgentId: Type.String({
          description: 'Exact target agent ID returned by list_agents. Each task must use a different agent.',
        }),
        prompt: Type.String({ description: 'Self-contained task instructions for this agent.' }),
        shareFileIds: Type.Optional(Type.Array(Type.String(), {
          description: 'Optional uploaded-file IDs (or their /shared/... read_shared_file paths) to make available to this agent.',
        })),
      }), {
        minItems: 2,
        maxItems: maxParallel,
        description: `Independent tasks, one per distinct agent (2-${maxParallel}).`,
      }),
      timeoutMs: Type.Optional(Type.Number({
        description: 'Optional shorter timeout per task in milliseconds; bounded by the active execution policy and parent deadline.',
      })),
    }),
    async execute(_toolCallId, params, signal, onUpdate) {
      const p = params as { tasks: ParallelTask[]; timeoutMs?: number };
      const tasks = Array.isArray(p.tasks) ? p.tasks : [];
      const targets = tasks.map(task => task.toAgentId).join(', ');

      const blocked = blockedByTurnGate(fromSessionId, targets);
      if (blocked) return blocked;
      if (tasks.length < 2 || tasks.length > maxParallel) {
        return {
          content: text(`Delegation failed: delegate_parallel requires 2-${maxParallel} tasks; received ${tasks.length}.`),
          details: { isError: true },
        };
      }
      const seen = new Set<string>();
      for (const task of tasks) {
        const key = String(task.toAgentId ?? '').toLowerCase();
        if (!key || seen.has(key)) {
          return {
            content: text('Delegation failed: each delegate_parallel task must target a different agent. Combine work for the same agent into one task.'),
            details: { isError: true },
          };
        }
        seen.add(key);
      }
      const capability = getCapability();
      if (!capability) {
        return { content: text('Delegation is unavailable for this session.'), details: { isError: true } };
      }

      agentLog('INFO', fromSessionId, `delegate_parallel:start targets=${targets}`);
      const progress = new Map<string, string>(tasks.map(task => [task.toAgentId, 'Starting...']));
      const emitProgress = () => onUpdate?.({
        content: text([...progress].map(([agentId, line]) => `[${agentId}] ${line}`).join('\n')),
        details: {},
      });
      emitProgress();

      const timeoutMs = p.timeoutMs;
      const outcomes = await Promise.all(tasks.map(async task => {
        const outcome = await runDelegation({
          fromSessionId,
          capability,
          toAgentId: task.toAgentId,
          prompt: task.prompt,
          shareFileIds: task.shareFileIds,
          timeoutMs,
          signal,
          onProgress: update => {
            const line = progressLine(update);
            if (line) progress.set(task.toAgentId, line);
            emitProgress();
          },
        });
        progress.set(task.toAgentId, `■ ${PARALLEL_STATUS_LABEL[parallelStatus(outcome)]}`);
        emitProgress();
        return outcome;
      }));

      const sections = outcomes.map(outcome => {
        const heading = `## ${outcome.toAgentId} — ${PARALLEL_STATUS_LABEL[parallelStatus(outcome)]}`;
        if (outcome.kind === 'error') return `${heading}\n${outcome.message}`;
        if (outcome.kind === 'empty') return `${heading}\n(The delegated agent returned no response content.)`;
        return `${heading}\n${outcome.result}`;
      });

      const pending = outcomes.filter(
        (outcome): outcome is Extract<DelegationOutcome, { kind: 'completed' }> =>
          outcome.kind === 'completed' && outcome.report.status === 'needs_confirmation',
      );
      let body = `[Parallel delegation: ${tasks.length} tasks]\n\n${sections.join('\n\n')}`;
      if (pending.length > 0) {
        _delegationTurnGates.set(fromSessionId, { agentId: pending[0].toAgentId, report: pending[0].report });
        body += '\n\n---\n[Delegation status: confirmation required]\n' +
          pending.map(outcome =>
            `- ${outcome.toAgentId}: Completed: ${outcome.report.summary} | Remaining: ${outcome.report.remaining ?? 'Not provided'}`,
          ).join('\n') +
          '\nAsk the user how to proceed for these agents. Do not delegate again in this turn.';
      }

      const failed = outcomes.filter(outcome => outcome.kind === 'error').length;
      if (failed > 0 && pending.length === 0) {
        _delegationTurnGates.set(fromSessionId, { agentId: targets, report: {
          status: 'needs_confirmation', summary: `${failed} delegated task(s) failed.`,
          remaining: 'Check run state and ask the user before retrying failed work.',
        } });
        body += '\n\nSome tasks failed. Do not delegate again in this turn; ask the user before retrying.';
      }
      agentLog(failed === outcomes.length ? 'ERROR' : 'INFO', fromSessionId,
        `delegate_parallel:done targets=${targets} failed=${failed} needs_confirmation=${pending.length}`);
      return {
        content: text(body),
        details: {
          isError: failed === outcomes.length,
          requiresMainDecision: pending.length > 0 || failed > 0,
          parallel: outcomes.map(outcome => ({
            toAgentId: outcome.toAgentId,
            status: parallelStatus(outcome),
            ...(outcome.kind === 'completed' ? { delegationStatus: outcome.report } : {}),
          })),
        },
      };
    },
  };
}

const PROGRESS_ACTIVITY_LINES = 6;
const PROGRESS_TEXT_CHARS = 400;

/** Live progress view of one delegated run: recent activity steps plus a tail of its visible text. */
export class DelegateProgress {
  private readonly activity: string[] = [];
  private readonly openTools = new Map<string, number>();

  constructor(private readonly onProgress: (progress: string) => void) {}

  step(line: string, toolCallId?: string): void {
    // One failure is relayed as both error and delegation_error; show it once.
    if (!toolCallId && this.activity.at(-1) === line) return;
    this.activity.push(line);
    if (this.activity.length > PROGRESS_ACTIVITY_LINES) {
      const dropped = this.activity.length - PROGRESS_ACTIVITY_LINES;
      this.activity.splice(0, dropped);
      for (const [id, index] of this.openTools) {
        if (index < dropped) this.openTools.delete(id);
        else this.openTools.set(id, index - dropped);
      }
    }
    if (toolCallId) this.openTools.set(toolCallId, this.activity.length - 1);
  }

  /** Replace the matching tool_start line so each tool occupies one line. */
  finishTool(toolCallId: string | undefined, line: string): void {
    const index = toolCallId === undefined ? undefined : this.openTools.get(toolCallId);
    if (index === undefined) this.step(line);
    else {
      this.activity[index] = line;
      this.openTools.delete(toolCallId!);
    }
  }

  emit(textParts: readonly string[] = []): void {
    // Models often stream leading blank lines; never let whitespace replace useful progress.
    const visible = textParts.join('').trim();
    const preview = visible.length > PROGRESS_TEXT_CHARS ? '…' + visible.slice(-PROGRESS_TEXT_CHARS) : visible;
    const progress = [this.activity.join('\n'), preview].filter(Boolean).join('\n\n');
    if (progress) this.onProgress(progress);
  }
}

function toolArgsSummary(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const a = args as Record<string, unknown>;
  const value = a.command ?? a.path ?? a.filePath ?? a.query ?? a.pattern ?? a.url ?? a.toAgentId ?? a.summary ?? a.status;
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const line = String(value).replace(/\s+/g, ' ').trim();
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

function toolLine(icon: string, evt: Record<string, unknown>, args: unknown): string {
  const summary = toolArgsSummary(args);
  return `${icon} ${String(evt.toolName ?? 'tool')}${summary ? `: ${summary}` : ''}`;
}

/** 將子代理人 SSE 事件轉為進度文字（僅顯示有意義的事件）*/
function handleDelegateEvent(
  evt: Record<string, unknown>,
  textParts: string[],
  progress: DelegateProgress,
  toolArgs: Map<string, unknown>,
): void {
  const toolCallId = typeof evt.toolCallId === 'string' ? evt.toolCallId : undefined;
  switch (evt.type) {
    case 'delegation_start':
      progress.step('▶ Starting...');
      break;
    case 'thinking_start':
      progress.step('💭 Thinking...');
      break;
    case 'tool_start':
      if (toolCallId) toolArgs.set(toolCallId, evt.args);
      progress.step(toolLine('🔧', evt, evt.args), toolCallId);
      break;
    case 'tool_end': {
      const args = toolCallId ? toolArgs.get(toolCallId) : undefined;
      if (toolCallId) toolArgs.delete(toolCallId);
      progress.finishTool(toolCallId, toolLine(evt.isError ? '❌' : '✓', evt, args));
      break;
    }
    case 'text_delta':
      if (typeof evt.delta !== 'string') return;
      textParts.push(evt.delta);
      // 只傳最近片段作為即時預覽；最終完整結果由 execute() 回傳的 content 呈現
      if (!evt.delta.trim()) return;
      break;
    case 'delegation_end':
      // The final envelope also contains locally imported artifact references.
      if (typeof evt.result === 'string') textParts.splice(0, textParts.length, evt.result);
      return;
    case 'model_retry':
      progress.step(`⏳ 模型重試 ${evt.attempt ?? '?'}/${evt.maxAttempts ?? '?'}：${evt.message ?? '模型回應失敗'}`);
      break;
    case 'delegation_error':
    case 'error':
      progress.step(`⚠️ ${evt.message ?? evt.errorMessage ?? 'Unknown error'}`);
      break;
    default:
      return;
  }
  progress.emit(textParts);
}
