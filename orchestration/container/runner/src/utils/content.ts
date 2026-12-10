/**
 * 純文字工具函式（無副作用，不依賴任何模組狀態）
 */

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';

/** 從 AgentSession message content（string | ContentBlock[]）取純文字。 */
export function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return (content as any[]).filter(b => b?.type === 'text').map(b => b.text ?? '').join('');
  return String(content ?? '');
}

export function emptyRunUsage() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalCostUsd: 0 };
}

export function addUsage(total: ReturnType<typeof emptyRunUsage>, usage: Usage | undefined): void {
  if (!usage) return;
  total.inputTokens += usage.input;
  total.outputTokens += usage.output;
  total.cacheReadTokens += usage.cacheRead;
  total.cacheWriteTokens += usage.cacheWrite;
  total.totalCostUsd += usage.cost.total;
}

export function lastAssistantMessage(msgs: AgentMessage[]): AssistantMessage | undefined {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const message = msgs[i];
    if (message.role === 'assistant') return message;
  }
  return undefined;
}

/**
 * 附件路徑供本代理人直接處理時使用；委派時由 Runtime 自動傳遞本輪附件。
 */
export function appendAttachmentHint(message: string, attachments: any[]): string {
  if (!attachments || attachments.length === 0) return message;
  // delegate_agent may already place the resolved paths in the transported prompt.
  if (message.includes('[委派附件]')) return message;
  const list = attachments
    .map((a: any) => `  • ${a.originalName}  路徑：${a.containerPath}  MIME：${a.mimeType}`)
    .join('\n');
  return `${message}\n\n[附件] 以下本輪授權的使用者共用檔案已就緒。若由你直接處理，使用 read 或對應專業工具；若由子代理人處理，委派工具會自動傳遞本輪附件，不要先讀取或抄入路徑。產出直接寫入 Runtime 綁定的使用者目錄：\n${list}`;
}
