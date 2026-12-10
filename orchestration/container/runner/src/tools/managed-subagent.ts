import path from 'node:path';
import fs from 'node:fs/promises';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { getPromptExecution } from '../services/prompt-execution.service.js';
import { SESSIONS_DIR } from '../config.js';
import { agentLog } from '../logger.js';

function isNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function managedSubagentTool(tool: ToolDefinition, sessionId: string, maxParallel: number, delegated = true): ToolDefinition {
  return {
    ...tool,
    executionMode: 'sequential',
    description: `${tool.description}\n${delegated ? 'Delegated sessions support foreground single/parallel local tasks only; no background, schedules, chains, or management actions.' : 'Foreground tasks inherit the owning prompt deadline. Explicit background tasks have an independent lifetime.'}`,
    async execute(callId, params, signal, update, context) {
      const input = params as Record<string, unknown>;
      const stateDir = path.join(SESSIONS_DIR, sessionId, 'subagent-state');
      await fs.mkdir(stateDir, { recursive: true });
      // Plugin progress/artifacts follow its context cwd; child work follows the explicit cwd.
      const pluginContext = { ...context, cwd: stateDir };
      const childInput = { ...input, cwd: context?.cwd };
      const reject = (message: string) => {
        agentLog('WARN', sessionId, `subagent:blocked ${message}`);
        return { content: [{ type: 'text' as const, text: message }], details: { isError: true }, isError: true };
      };
      if (!delegated && (input.async === true || input.action || input.schedule)) {
        agentLog('INFO', sessionId, `subagent:independent_lifetime toolCallId=${callId}`);
        return tool.execute(callId, childInput, signal, update, pluginContext);
      }
      if (delegated && (input.async === true || input.chain || input.action || input.schedule || input.share === true)) {
        return reject('Delegated sessions allow only foreground local single/parallel subagent tasks.');
      }
      const tasks = Array.isArray(input.tasks) ? input.tasks : [input];
      if (tasks.some(task => !task || typeof task !== 'object'
        || (task.count !== undefined && (!Number.isInteger(task.count) || task.count < 1)))) {
        return reject('Each local task count must be a positive integer.');
      }
      const count = tasks.reduce((sum, task) => sum + (task.count ?? 1), 0);
      if (!Number.isInteger(count) || count < 1 || count > maxParallel) {
        return reject(`Local subagent batch must contain 1-${maxParallel} tasks, including repeated counts.`);
      }
      const execution = getPromptExecution(sessionId);
      if (!execution || execution.abortReason || execution.record.deadlineAt <= Date.now()) {
        return reject('The owning prompt is no longer running.');
      }
      signal?.throwIfAborted();
      const remaining = Math.max(1, execution.record.deadlineAt - Date.now());
      const limits = [input.timeoutMs, input.maxRuntimeMs].filter(value => value !== undefined);
      if (limits.some(value => typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
        return reject('Local subagent timeouts must be positive finite numbers.');
      }
      const timeoutMs = Math.max(1, Math.min(remaining, ...limits.map(Number)));
      agentLog('INFO', sessionId, `subagent:start parentRunId=${execution.record.runId} toolCallId=${callId} count=${count}`);
      // pi-subagents 0.34 writes debug artifacts to <cwd>/.pi-subagents (the shared per-user
      // dir) and never prunes them; the child transcript is already kept per session in sessionDir.
      const result = await tool.execute(callId, {
        ...childInput, async: false, ...(delegated ? { clarify: false, share: false } : {}),
        artifacts: false, concurrency: maxParallel, timeoutMs, maxRuntimeMs: timeoutMs,
        sessionDir: path.join(SESSIONS_DIR, sessionId, 'subagent-runs', execution.record.runId),
      }, signal, update, pluginContext);
      agentLog('INFO', sessionId, `subagent:end parentRunId=${execution.record.runId} toolCallId=${callId}`);
      const details = result.details;
      if (result.usage || !details || typeof details !== 'object' || !('totalChildUsage' in details)
        || details.totalChildUsage === undefined) return result;
      const childUsage = details.totalChildUsage;
      if (childUsage && typeof childUsage === 'object'
        && 'input' in childUsage && isNonNegative(childUsage.input)
        && 'output' in childUsage && isNonNegative(childUsage.output)
        && 'cacheRead' in childUsage && isNonNegative(childUsage.cacheRead)
        && 'cacheWrite' in childUsage && isNonNegative(childUsage.cacheWrite)
        && 'cost' in childUsage && isNonNegative(childUsage.cost)) {
        const { input, output, cacheRead, cacheWrite, cost } = childUsage;
        const totalTokens = input + output + cacheRead + cacheWrite;
        if ((totalTokens || cost) && Number.isFinite(totalTokens)) {
          return { ...result, usage: { input, output, cacheRead, cacheWrite, totalTokens,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } } };
        }
        if (!totalTokens && !cost) return result;
      }
      agentLog('WARN', sessionId, `subagent:invalid_usage toolCallId=${callId}`);
      return result;
    },
  };
}
