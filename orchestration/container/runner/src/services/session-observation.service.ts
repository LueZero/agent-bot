import type { SessionEntry } from '../session-manager.js';
import type { PromptExecution } from './prompt-execution.service.js';

// This observes SDK input queues. It is not another execution queue. Keep user
// controls separate from internal verification/budget prompts in the same SDK.
const controls = new WeakMap<PromptExecution, { action: string; text: string }[]>();
export function observeUserControl(execution: PromptExecution, action: string, text: string): void {
  const items = controls.get(execution) ?? [];
  if (items.length < 256) items.push({ action, text });
  controls.set(execution, items);
}
function userQueue(execution: PromptExecution | undefined, action: string, pending: readonly string[]): string[] {
  const remaining = (execution && controls.get(execution) || []).filter(item => item.action === action).map(item => item.text);
  return pending.filter(text => { const index = remaining.indexOf(text); if (index < 0) return false; remaining.splice(index, 1); return true; });
}

/** Read-only: never creates/restores a Session, starts a model, or consumes input. */
export function observeSession(entry: SessionEntry | undefined, execution: PromptExecution | undefined, locked: boolean) {
  const session = entry?.session;
  const state = execution?.record.status === 'cancelling' ? 'cancelling'
    : execution || locked || session?.isStreaming || session?.isCompacting ? 'running' : 'idle';
  const active = new Set(session?.getActiveToolNames() ?? []);
  const actualModel = session?.model;
  return {
    version: 1, observedAt: Date.now(), availability: 'available', state, loaded: !!entry,
    activeRun: execution ? { runId: execution.record.runId, kind: execution.record.kind, deadlineAt: execution.record.deadlineAt } : null,
    model: actualModel ? { id: actualModel.id, name: actualModel.name, provider: actualModel.provider, contextWindow: entry?.agentConfig?.contextWindow ?? actualModel.contextWindow } : null,
    thinkingLevel: session?.thinkingLevel ?? null,
    capabilities: { resolved: !!entry, tools: (session?.getAllTools() ?? []).filter(tool => active.has(tool.name)).map(({ name, description, parameters }) => ({ name, description, parameters })) },
    queues: { supported: !!entry, scope: 'user', steering: userQueue(execution, 'steer', session?.getSteeringMessages() ?? []), followUp: userQueue(execution, 'follow-up', session?.getFollowUpMessages() ?? []) },
  };
}
