const DELEGATION_TOOLS = new Set(['delegate_agent', 'delegate_parallel'])

/** Display name for a delegation tool call, or undefined when the tool is not a delegation. */
export function delegationDisplayName(
  toolName: string,
  args: Record<string, unknown> | undefined,
): string | undefined {
  if (!DELEGATION_TOOLS.has(toolName)) return undefined
  if (toolName === 'delegate_parallel') {
    const targets = Array.isArray(args?.tasks)
      ? args.tasks
        .map(task => (task && typeof task === 'object' ? (task as Record<string, unknown>).toAgentId : undefined))
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
      : []
    return targets.length > 0 ? `平行：${targets.join('、')}` : '平行委派'
  }
  const target = args?.toAgentId ?? args?.agentId
  return typeof target === 'string' && target ? target : '代理人'
}
