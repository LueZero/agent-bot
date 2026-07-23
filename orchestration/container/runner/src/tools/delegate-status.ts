/** Structured completion handoff for delegated agents. */
import { Type } from '@earendil-works/pi-ai';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';

export type DelegateStatus = 'success' | 'needs_confirmation';

export interface DelegateStatusReport {
  status: DelegateStatus;
  summary: string;
  remaining?: string;
}

interface LegacyDelegateStatusReport {
  completion: 'completed' | 'partial' | 'blocked';
  summary: string;
  remaining?: string;
  canProceedNext?: boolean;
}

/**
 * Normalize current and legacy reports at the transport boundary.
 * Legacy support allows rolling upgrades and replaying older sessions, while
 * newly exposed tool schemas only advertise the two current states.
 */
export function normalizeDelegateStatusReport(
  submitted: DelegateStatusReport | LegacyDelegateStatusReport,
): DelegateStatusReport {
  const report = submitted as DelegateStatusReport & Partial<LegacyDelegateStatusReport>;
  const summary = typeof report.summary === 'string' ? report.summary.trim() : '';
  const remaining = typeof report.remaining === 'string' ? report.remaining.trim() : '';

  let status: DelegateStatus;
  if (report.status === 'success' || report.status === 'needs_confirmation') {
    status = report.status;
  } else {
    status = report.completion === 'completed' && report.canProceedNext !== false && !remaining
      ? 'success'
      : 'needs_confirmation';
  }

  return {
    status,
    summary,
    ...(remaining ? { remaining } : {}),
  };
}

export function makeDelegateStatusTool(): ToolDefinition {
  return {
    name: 'delegate_status',
    label: 'Report delegation status',
    description:
      'Call exactly once when delegated work ends. Report success when complete, or needs_confirmation when the main agent or user must decide how to proceed. ' +
      'A valid report terminates the delegated run immediately. needs_confirmation requires remaining.',
    parameters: Type.Object({
      status: Type.Union([
        Type.Literal('success'),
        Type.Literal('needs_confirmation'),
      ], { description: 'success means complete; needs_confirmation means a decision is required before continuing.' }),
      summary: Type.String({ description: 'Brief summary of completed work or the current state.' }),
      remaining: Type.Optional(Type.String({ description: 'Decision required, blocker, or work that remains.' })),
    }),
    async execute(_toolCallId, params) {
      const report = normalizeDelegateStatusReport(params as DelegateStatusReport);
      if (!report.summary) {
        return {
          content: [{ type: 'text' as const, text: 'summary must not be empty. Add a summary and submit the report again.' }],
          details: { isError: true },
        };
      }
      if (report.status === 'needs_confirmation' && !report.remaining) {
        return {
          content: [{ type: 'text' as const, text: 'needs_confirmation requires remaining. Describe what must be decided or completed and submit again.' }],
          details: { isError: true },
        };
      }
      return {
        content: [{
          type: 'text' as const,
          text: report.status === 'success'
            ? 'Delegated work completed successfully.'
            : 'Delegated work requires confirmation and has been handed back to the main agent.',
        }],
        details: { delegateStatus: report },
        terminate: true,
      };
    },
  };
}
