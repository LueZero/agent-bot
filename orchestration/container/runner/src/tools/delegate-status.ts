/** Structured completion handoff for delegated agents. */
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
      remaining: remaining || '仍有未完成事項，主代理人目前不能安全進入下一步。',
    };
  }
  return remaining ? { ...report, remaining } : report;
}

export function makeDelegateStatusTool(): ToolDefinition {
  return {
    name: 'delegate_status',
    label: '回報委派狀態',
    description:
      '回報委派工作的最終結構化狀態給主代理人。這必須是委派任務最後一次工具呼叫。' +
      'completed 表示工作已全部完成且 canProceedNext=true；partial 表示已有成果但仍有未完成事項；' +
      'blocked 表示受到明確阻礙。partial 或 blocked 必須填寫 remaining。',
    parameters: Type.Object({
      completion: Type.Union([
        Type.Literal('completed'),
        Type.Literal('partial'),
        Type.Literal('blocked'),
      ], { description: '委派工作的完成狀態。' }),
      summary: Type.String({ description: '已完成內容與重要結果的簡潔摘要。' }),
      remaining: Type.Optional(Type.String({ description: '尚未完成的事項或具體阻礙；completed 時省略。' })),
      canProceedNext: Type.Boolean({ description: '主代理人是否能安全進入下一步；completed 時必須為 true。' }),
    }),
    async execute(_toolCallId, params) {
      const submitted = params as DelegateStatusReport;
      const report = normalizeDelegateStatusReport(submitted);
      if (report.completion !== 'completed' && !report.remaining?.trim()) {
        return {
          content: [{ type: 'text' as const, text: '狀態無效：partial 或 blocked 必須提供 remaining。範例：{"completion":"blocked","summary":"已確認問題位置","remaining":"缺少資料庫權限","canProceedNext":false}' }],
          details: { isError: true },
        };
      }
      return {
        content: [{
          type: 'text' as const,
          text: submitted.completion === report.completion
            ? `已向主代理人回報委派狀態：${report.completion}`
            : `提交內容互相矛盾，平台已將狀態正規化為：${report.completion}`,
        }],
        details: { delegateStatus: report },
      };
    },
  };
}
