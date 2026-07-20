/**
 * 自訂工具：delegate_status
 *
 * 供被委派代理人向 Main 回報結構化完成程度。這個工具不直接詢問前端；
 * delegate_agent 會從 A2A SSE 的 tool_start args 取得狀態，再交由 Main 回覆使用者。
 */
import { Type } from '@earendil-works/pi-ai';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';

export type DelegateCompletion = 'completed' | 'partial' | 'blocked';

export interface DelegateStatusReport {
  completion: DelegateCompletion;
  summary: string;
  remaining?: string;
  canProceedNext: boolean;
}

/** Enforce status invariants even when the delegated model submits contradictory fields. */
export function normalizeDelegateStatusReport(report: DelegateStatusReport): DelegateStatusReport {
  const remaining = report.remaining?.trim();
  if (report.completion === 'completed' && (remaining || !report.canProceedNext)) {
    return {
      ...report,
      completion: 'partial',
      remaining: remaining || '代理人回報目前不可安全進入下一個委派。',
    };
  }
  return remaining ? { ...report, remaining } : report;
}

export function makeDelegateStatusTool(): ToolDefinition {
  return {
    name: 'delegate_status',
    label: '回報委派完成程度',
    description:
      '被委派任務結束前必須呼叫一次，向 Main 回報完成程度。' +
      'completed 表示沒有任何 remaining 且可直接進入下一個委派；只要仍有等待使用者確認或其他 remaining 就必須使用 partial；' +
      'blocked 表示目前無法完成。此工具只回報狀態，不直接詢問前端。',
    parameters: Type.Object({
      completion: Type.Union([
        Type.Literal('completed'),
        Type.Literal('partial'),
        Type.Literal('blocked'),
      ], { description: '目前委派工作的完成程度' }),
      summary: Type.String({ description: '已完成內容的精簡摘要' }),
      remaining: Type.Optional(Type.String({ description: '尚未處理、等待決定或阻塞的事項；completed 時不得提供' })),
      canProceedNext: Type.Boolean({ description: '目前是否可以安全交給下一位代理人；completed 時必須為 true' }),
    }),
    async execute(_toolCallId, params) {
      const submitted = params as DelegateStatusReport;
      const report = normalizeDelegateStatusReport(submitted);
      if (report.completion !== 'completed' && !report.remaining?.trim()) {
        return {
          content: [{ type: 'text' as const, text: '狀態回報失敗：partial / blocked 必須提供 remaining' }],
          details: { isError: true },
        };
      }
      return {
        content: [{
          type: 'text' as const,
          text: submitted.completion === report.completion
            ? `已向 Main 回報委派狀態：${report.completion}`
            : `狀態欄位互相矛盾，已正規化為：${report.completion}`,
        }],
        details: { delegateStatus: report },
      };
    },
  };
}
