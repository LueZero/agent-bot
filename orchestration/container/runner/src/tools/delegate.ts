/**
 * 自訂工具：delegate_agent / delegate_parallel
 *
 * 將任務委派給其他代理人（A2A）。delegate_parallel 在單次工具呼叫中同時派出多個不同代理人；
 * 實際平行上限由 Orchestrator 依 agent.json 的 delegation.maxParallel 強制執行。
 */
import { nanoid } from 'nanoid';
import { Type } from 'typebox';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { ORCHESTRATOR_URL, AGENT_ID } from '../config.js';
import { abortTimeoutMs, failureCode, failureMessage, timeoutSignal } from '../utils/execution-policy.js';
import { agentLog } from '../logger.js';
import { getSessionAttachments, setSessionAttachments } from '../session-manager.js';
import { relativeFilePath, StorageError } from '../shared-storage.js';
import { getPromptExecution } from '../services/prompt-execution.service.js';
import { normalizeDelegateStatusReport, type DelegateStatusReport } from './delegate-status.js';
import { MAX_TOOL_PRESENTATIONS, readToolPresentations, type ToolPresentation } from '../utils/tool-presentation.js';

type VerifiedArtifact = {
  fileId: string; originalName: string; sourcePath: string; mimeType: string; sizeBytes: number; containerPath: string;
};

const _delegationTurnGates = new Map<string, Map<string, DelegateStatusReport>>();

export function beginDelegationTurn(sessionId: string): void {
  _delegationTurnGates.delete(sessionId);
}

const text = (msg: string) => [{ type: 'text' as const, text: msg }];
const taskPromptDescription = 'Self-contained request for this target. Include the relevant original intent and confirmed details from this conversation (subject, time and timezone, observed symptom, evidence source and requested output). Do not invent missing details or include unrelated history.';
const filePathsDescription = 'Current attachments are forwarded automatically; omit filePaths for them. For additional workspace files use exact paths relative to the current user file root.';

function prepareFilePaths<T extends { filePaths?: string[] }>(sessionId: string, tasks: T[]) {
  const selected = new Set(getSessionAttachments(sessionId).filter(file => file.fileId).map(file => file.containerPath));
  try {
    return { tasks: tasks.map(task => ({
      ...task, filePaths: task.filePaths?.filter(value => !selected.has(value)).map(relativeFilePath),
    })) };
  } catch (error) {
    if (!(error instanceof StorageError) || error.code !== 'INVALID_PATH') throw error;
    return { rejection: {
      content: text('No delegation was sent. ' + error.message + '. ' + filePathsDescription + ' Correct the arguments and try again.'),
      details: { isError: true, code: error.code, requiresMainDecision: false },
    } };
  }
}

async function* readDelegationEvents(response: Response): AsyncGenerator<Record<string, unknown>> {
  if (!response.body) throw new Error('Delegation response has no event stream');
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const value of response.body) {
    buffer += decoder.decode(value, { stream: true });
    let boundary: RegExpExecArray | null;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const data = frame.split(/\r?\n/).find(line => line.startsWith('data:'))?.slice(5).trim();
      if (data) {
        const parsed: unknown = JSON.parse(data);
        if (parsed && typeof parsed === 'object') yield parsed as Record<string, unknown>;
      }
    }
  }
}

function rememberPendingTarget(sessionId: string, target: string, report: DelegateStatusReport) {
  let pending = _delegationTurnGates.get(sessionId);
  if (!pending) _delegationTurnGates.set(sessionId, pending = new Map());
  pending.set(target.toLowerCase(), report);
}

function blockedByTurnGate(fromSessionId: string, targets: string[]) {
  const pending = _delegationTurnGates.get(fromSessionId);
  const blocked = targets.flatMap(agentId => {
    const report = pending?.get(agentId.toLowerCase());
    return report ? [{ agentId, report }] : [];
  });
  if (!blocked.length) return undefined;
  const [first] = blocked;
  agentLog('WARN', fromSessionId,
    `delegate:blocked_by_status targets=${blocked.map(item => item.agentId).join(',')}`);
  return {
    content: text(
      `No new delegation was sent. These targets already have work that needs confirmation in this turn:\n` +
      blocked.map(({ agentId, report }) => `- ${agentId}: ${report.summary} ${report.remaining ?? ''}`.trimEnd()).join('\n') +
      '\nDo not retry or reassign the pending work before the user responds. Unrelated work the user already requested may continue with other targets.'
    ),
    details: { isError: true, blockedByDelegateStatus: first.report, blockedTargets: blocked.map(item => item.agentId) },
  };
}

type DelegationOutcome =
  | { kind: 'error'; toAgentId: string; message: string; code?: string; notDispatched?: boolean }
  | { kind: 'empty'; toAgentId: string }
  | { kind: 'completed'; toAgentId: string; result: string; report: DelegateStatusReport; artifacts?: VerifiedArtifact[] };

interface DelegationRequest {
  fromSessionId: string;
  capability: string;
  toAgentId: string;
  prompt: string;
  filePaths?: string[]; shareFileIds?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress: (progress: string) => void;
  onPresentations: (cards: ToolPresentation[]) => void;
}

/** Run one A2A Task through the Orchestrator gateway. Never throws. */
async function runDelegation(req: DelegationRequest): Promise<DelegationOutcome> {
  const { fromSessionId, toAgentId, timeoutMs } = req;
  const preview = req.prompt.length > 80 ? req.prompt.slice(0, 80) + '...' : req.prompt;
  // 每次委派生成唯一 traceId，串接 orchestrator 全鏈 log
  const traceId = nanoid(8);
  const parentExecution = getPromptExecution(fromSessionId);
  if (!parentExecution || parentExecution.abortReason) return { kind: 'error', toAgentId, notDispatched: true, message: 'Delegation requires an active owning Run.' };
  const policy = parentExecution.record.policy;
  const effectiveTimeout = Math.min(timeoutMs ?? policy.delegationTimeoutMs, policy.delegationTimeoutMs, parentExecution.record.deadlineAt - Date.now() - abortTimeoutMs(policy, 2));
  if (!Number.isInteger(effectiveTimeout) || effectiveTimeout < 1) {
    return { kind: 'error', toAgentId, notDispatched: true, message: 'Delegation has no remaining execution budget, or timeoutMs is invalid.' };
  }
  const runId = nanoid();
  const deadlineAt = Date.now() + effectiveTimeout;
  const currentFiles = getSessionAttachments(fromSessionId);
  let taskText = req.prompt;
  for (const file of currentFiles) {
    if (file.containerPath) taskText = taskText.replaceAll(file.containerPath, () => file.originalName);
  }
  agentLog('INFO', fromSessionId, `delegate:start to=${toAgentId} traceId=${traceId} prompt="${preview}"`);

  // 自動帶入當前 session 的附件 fileId
  const storedFileIds = currentFiles.map(a => a.fileId).filter(Boolean);
  const mergedFileIds = [...new Set([...(req.shareFileIds ?? []), ...storedFileIds])];

  const lifetime = timeoutSignal(effectiveTimeout, req.signal, 'TIMEOUT');
  const headers = {
    'Content-Type': 'application/json',
    'X-Delegation-Capability': req.capability,
  };
  try {
    const requestBody = JSON.stringify({
      fromAgentId: AGENT_ID,
      fromSessionId,
      toAgentId,
      prompt: taskText,
      filePaths: req.filePaths,
      shareFileIds: mergedFileIds.length > 0 ? mergedFileIds : undefined,
      timeoutMs: effectiveTimeout,
      deadlineAt,
      runId,
      parentRunId: parentExecution.record.runId,
      traceId,
      executionPolicy: policy,
      depth: 0,
    });
    const url = `${ORCHESTRATOR_URL.replace(/\/+$/, '')}/a2a/delegations/stream`;

    const textParts: string[] = [];
    const progress = new DelegateProgress(req.onProgress);
    const toolArgs = new Map<string, unknown>();
    let usageData: any;
    let delegationPaused: { reason: string; instruction?: string } | null = null;
    let delegationError: string | null = null; // 記錄 delegation_error/error 訊息
    let errorCode: string | undefined;
    let notDispatched = false;
    let delegateStatus: DelegateStatusReport | null = null;
    let toolCallAfterDelegateStatus = false;
    let terminalReceived = false;
    let standardCompleted = false;
    let undeliveredFiles: string[] = [];
    let artifacts: VerifiedArtifact[] = [];
    const seenEventSequences = new Set<number>();

    const processEvent = (evt: Record<string, unknown>) => {
      if (typeof evt.eventSequence === 'number') {
        if (seenEventSequences.has(evt.eventSequence)) return;
        seenEventSequences.add(evt.eventSequence);
      }
      if (evt.type === 'delegation_end') {
        terminalReceived = true;
        standardCompleted = evt.standardCompleted === true;
        if (Array.isArray(evt.artifacts)) {
          artifacts = evt.artifacts as VerifiedArtifact[];
          setSessionAttachments(fromSessionId, [...getSessionAttachments(fromSessionId), ...artifacts]);
        }
        if (Array.isArray(evt.undeliveredFiles)) {
          undeliveredFiles = evt.undeliveredFiles.filter((item): item is string => typeof item === 'string').slice(0, 20);
        }
      }
      if (evt.type === 'tool_start' && delegateStatus && evt.toolName !== 'delegate_status') {
        toolCallAfterDelegateStatus = true;
      }
      if (evt.type === 'tool_end' && evt.isError !== true && evt.presentations) {
        req.onPresentations(readToolPresentations(evt.presentations));
      }
      if (evt.type === 'tool_end' && evt.toolName === 'delegate_status' && evt.isError !== true) {
        const report = (evt.details as any)?.delegateStatus as Parameters<typeof normalizeDelegateStatusReport>[0] | undefined;
        if (report && !delegateStatus) delegateStatus = normalizeDelegateStatusReport(report);
      }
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
        if (evt.type === 'delegation_error') {
          terminalReceived = true;
          notDispatched = evt.notDispatched === true;
        }
        const message = String(evt.message ?? evt.errorMessage ?? 'Unknown error');
        const code = evt.code ?? evt.errorCode;
        errorCode = typeof code === 'string' ? code : undefined;
        delegationError = typeof code === 'string' && code && !message.startsWith(code) ? `${code}: ${message}` : message;
      }
    };

    let reconnectAttempts = 0;
    while (!terminalReceived) {
      const connection = timeoutSignal(policy.connectTimeoutMs, lifetime.signal);
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers,
          body: requestBody,
          signal: connection.signal,
        });
        connection.dispose();
        if (!response.ok) {
          const body = await response.text();
          let code = `HTTP_${response.status}`;
          try {
            const parsed = JSON.parse(body) as { code?: unknown };
            if (typeof parsed.code === 'string') code = parsed.code;
          } catch { /* use HTTP status */ }
          const message = `${code}: ${body || response.statusText}`;
          if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
            agentLog('WARN', fromSessionId, `delegate:rejected to=${toAgentId} traceId=${traceId} http=${response.status}`);
            return { kind: 'error', toAgentId, code, notDispatched: reconnectAttempts === 0,
              message: `Delegation failed: ${message}` };
          }
          throw new Error(message);
        }
        for await (const event of readDelegationEvents(response)) {
          processEvent(event);
          if (terminalReceived) break;
          lifetime.signal.throwIfAborted();
        }
      } catch (streamError) {
        connection.dispose();
        lifetime.signal.throwIfAborted();
        if (reconnectAttempts >= 3) throw streamError;
      }

      if (!terminalReceived && reconnectAttempts >= 3) {
        throw new Error('STREAM_INCOMPLETE: delegation stream ended before its final handoff.');
      }
      if (!terminalReceived) {
        await new Promise(resolve => setTimeout(resolve, Math.min(250 * 2 ** reconnectAttempts, 1000)));
        reconnectAttempts += 1;
      }
    }

    const result = textParts.join('');
    if (delegationError !== null) {
      agentLog('ERROR', fromSessionId, `delegate:error to=${toAgentId} traceId=${traceId} error="${delegationError}"`);
      const partialNote = result.trim() ? `\n\nPartial result: ${result}` : '';
      return { kind: 'error', toAgentId, code: errorCode, notDispatched,
        message: `Delegation failed: ${delegationError}${partialNote}` };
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
    const report = normalizeDelegateStatusReport((delegateStatus ?? (standardCompleted && result.trim() ? {
      status: 'success', summary: 'The external A2A agent returned its final response.',
    } : pausedSnapshot ? {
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
    return { kind: 'completed', toAgentId, result: handoff + undeliveredNote, report, artifacts };
  } catch (err: any) {
    if (lifetime.signal.aborted) {
      try {
        const response = await fetch(
          `${ORCHESTRATOR_URL.replace(/\/+$/, '')}/a2a/delegations/${encodeURIComponent(runId)}/cancel`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ fromSessionId }),
            signal: AbortSignal.timeout(abortTimeoutMs(policy)),
          },
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      } catch (cancelError) {
        agentLog('WARN', fromSessionId, `delegate:cancel_unconfirmed to=${toAgentId} run=${runId} error="${String(cancelError)}"`);
      }
    }
    const code = failureCode(err, lifetime.signal);
    const message = /^STREAM_[A-Z_]+:/.test(String(err?.message)) ? String(err.message) : `${code}: ${failureMessage(code, err)}`;
    agentLog('ERROR', fromSessionId, `delegate:exception to=${toAgentId} traceId=${traceId} code=${code} err=${err?.message}`);
    return { kind: 'error', toAgentId, code, message: `Delegation failed: ${message}` };
  } finally {
    lifetime.dispose();
  }
}

function pendingReport(outcome: DelegationOutcome): DelegateStatusReport | undefined {
  if (outcome.kind === 'completed' && outcome.report.status === 'needs_confirmation') return outcome.report;
  if (outcome.kind === 'error' && !outcome.notDispatched) return {
    status: 'needs_confirmation', summary: outcome.message,
    remaining: 'Prior side effects may already have occurred. Check the run state before repeating this work.',
  };
}

const pendingInstruction = 'Ask the user about the pending work. Do not retry or reassign that work before the user responds. Unrelated work the user already requested may continue with other targets.';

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
      prompt: Type.String({ description: taskPromptDescription }),
      filePaths: Type.Optional(Type.Array(Type.String(), {
        description: filePathsDescription,
      })),
      timeoutMs: Type.Optional(Type.Number({ description: 'Optional shorter timeout in milliseconds; bounded by the active execution policy and parent deadline.' })),
    }),
    async execute(_toolCallId, params, signal, onUpdate) {
      const p = params as { toAgentId: string; prompt: string; filePaths?: string[]; shareFileIds?: string[]; timeoutMs?: number };

      const blocked = blockedByTurnGate(fromSessionId, [p.toAgentId]);
      if (blocked) return blocked;
      const capability = getCapability();
      if (!capability) {
        return { content: text('Delegation is unavailable for this session.'), details: { isError: true } };
      }

      const prepared = prepareFilePaths(fromSessionId, [p]);
      if (prepared.rejection) return prepared.rejection;
      const presentations: ToolPresentation[] = [];
      const outcome = await runDelegation({
        fromSessionId,
        capability,
        toAgentId: p.toAgentId,
        prompt: p.prompt,
        filePaths: prepared.tasks[0].filePaths,
        shareFileIds: p.shareFileIds,
        timeoutMs: p.timeoutMs,
        signal,
        onProgress: progress => onUpdate?.({ content: text(progress), details: {} }),
        onPresentations: cards => presentations.push(...cards.slice(0, MAX_TOOL_PRESENTATIONS - presentations.length)),
      });
      const display = presentations.length ? { presentations } : {};
      const pending = pendingReport(outcome);
      if (pending) rememberPendingTarget(fromSessionId, p.toAgentId, pending);

      if (outcome.kind === 'error') {
        const advice = pending ? `${pending.remaining} ${pendingInstruction}` : 'No delegation was sent. Correct the cause before trying again.';
        return { content: text(`${outcome.message}\n\n${advice}`),
          details: { isError: true, code: outcome.code, requiresMainDecision: Boolean(pending), ...display } };
      }
      if (outcome.kind === 'empty') {
        return { content: text('(The delegated agent returned no response content.)'), details: { isError: false, ...display } };
      }
      const { result, report } = outcome;
      if (report.status === 'needs_confirmation') {
        return {
          content: text(
            `${result}\n\n---\n` +
            `[Delegation status: confirmation required]\n` +
            `Completed: ${report.summary}\n` +
            `Remaining: ${report.remaining ?? 'Not provided'}\n` +
            pendingInstruction
          ),
          details: { delegationStatus: report, requiresMainDecision: true, ...display },
        };
      }
      return {
        content: text(result),
        details: { delegationStatus: report, requiresMainDecision: false, ...display,
          ...(outcome.artifacts?.length ? { verifiedDelegationArtifacts: outcome.artifacts } : {}) },
      };
    },
  };
}

type ParallelTask = { toAgentId: string; prompt: string; filePaths?: string[]; shareFileIds?: string[] };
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
        prompt: Type.String({ description: taskPromptDescription }),
        filePaths: Type.Optional(Type.Array(Type.String(), {
          description: filePathsDescription,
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

      const blocked = blockedByTurnGate(fromSessionId, tasks.map(task => task.toAgentId));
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

      // Validate the entire batch before any target can start.
      const prepared = prepareFilePaths(fromSessionId, tasks);
      if (prepared.rejection) return prepared.rejection;
      agentLog('INFO', fromSessionId, `delegate_parallel:start targets=${targets}`);
      const progress = new Map<string, string>(tasks.map(task => [task.toAgentId, 'Starting...']));
      const emitProgress = () => onUpdate?.({
        content: text([...progress].map(([agentId, line]) => `[${agentId}] ${line}`).join('\n')),
        details: {},
      });
      emitProgress();

      const timeoutMs = p.timeoutMs;
      const presentations: ToolPresentation[] = [];
      const outcomes = await Promise.all(prepared.tasks.map(async task => {
        const outcome = await runDelegation({
          fromSessionId,
          capability,
          toAgentId: task.toAgentId,
          prompt: task.prompt,
          filePaths: task.filePaths,
          shareFileIds: task.shareFileIds,
          timeoutMs,
          signal,
          onPresentations: cards => presentations.push(...cards.slice(0, MAX_TOOL_PRESENTATIONS - presentations.length)),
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
        if (outcome.kind === 'error') return `${heading}\n${outcome.message}${outcome.notDispatched ? '\nNo delegation was sent. Correct the cause before trying again.' : ''}`;
        if (outcome.kind === 'empty') return `${heading}\n(The delegated agent returned no response content.)`;
        return `${heading}\n${outcome.result}`;
      });

      const pending = outcomes.flatMap(outcome => {
        const report = pendingReport(outcome);
        if (!report) return [];
        rememberPendingTarget(fromSessionId, outcome.toAgentId, report);
        return [{ toAgentId: outcome.toAgentId, report }];
      });
      let body = `[Parallel delegation: ${tasks.length} tasks]\n\n${sections.join('\n\n')}`;
      if (pending.length > 0) {
        body += '\n\n---\n[Delegation status: confirmation required]\n' +
          pending.map(outcome =>
            `- ${outcome.toAgentId}: Completed: ${outcome.report.summary} | Remaining: ${outcome.report.remaining ?? 'Not provided'}`,
          ).join('\n') +
          '\n' + pendingInstruction;
      }

      const failed = outcomes.filter(outcome => outcome.kind === 'error').length;
      const artifacts = outcomes.flatMap(outcome => outcome.kind === 'completed' && outcome.report.status === 'success' ? outcome.artifacts ?? [] : []);
      agentLog(failed === outcomes.length ? 'ERROR' : 'INFO', fromSessionId,
        `delegate_parallel:done targets=${targets} failed=${failed} needs_confirmation=${pending.length}`);
      return {
        content: text(body),
        details: {
          isError: failed === outcomes.length,
          requiresMainDecision: pending.length > 0,
          ...(presentations.length ? { presentations } : {}),
          ...(artifacts.length ? { verifiedDelegationArtifacts: artifacts } : {}),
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
