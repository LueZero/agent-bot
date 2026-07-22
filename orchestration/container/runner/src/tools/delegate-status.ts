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
    label: '回報委派狀態',
    description:
      '委派代理完成工作時只呼叫一次，回報 success（已完成）或 needs_confirmation（需要主代理或使用者確認）。' +
      '有效回報會立即結束本次委派執行。needs_confirmation 必須說明 remaining。',
    parameters: Type.Object({
      status: Type.Union([
        Type.Literal('success'),
        Type.Literal('needs_confirmation'),
      ], { description: 'success 表示完成；needs_confirmation 表示需要確認後才能繼續。' }),
      summary: Type.String({ description: '已完成內容或目前狀況的簡短摘要。' }),
      remaining: Type.Optional(Type.String({ description: '需要確認的事項或尚未完成內容。' })),
    }),
    async execute(_toolCallId, params) {
      const report = normalizeDelegateStatusReport(params as DelegateStatusReport);
      if (!report.summary) {
        return {
          content: [{ type: 'text' as const, text: 'summary 不可為空，請補充後重新回報一次。' }],
          details: { isError: true },
        };
      }
      if (report.status === 'needs_confirmation' && !report.remaining) {
        return {
          content: [{ type: 'text' as const, text: 'needs_confirmation 必須提供 remaining，請補充後重新回報一次。' }],
          details: { isError: true },
        };
      }
      return {
        content: [{
          type: 'text' as const,
          text: report.status === 'success'
            ? '委派工作已成功完成。'
            : '委派工作需要確認，已交回主代理處理。',
        }],
        details: { delegateStatus: report },
        terminate: true,
      };
    },
  };
}
