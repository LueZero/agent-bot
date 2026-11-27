/**
 * 純文字工具函式（無副作用，不依賴任何模組狀態）
 */

/** 從 AgentSession message content（string | ContentBlock[]）取純文字。 */
export function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return (content as any[]).filter(b => b?.type === 'text').map(b => b.text ?? '').join('');
  return String(content ?? '');
}

/** 從 agent_end 事件的 messages 累加 usage。 */
export function sumUsage(msgs: any[]) {
  const u = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalCostUsd: 0 };
  for (const m of msgs) {
    if (m.role === 'assistant' && m.usage) {
      u.inputTokens      += m.usage.input      ?? 0;
      u.outputTokens     += m.usage.output     ?? 0;
      u.cacheReadTokens  += m.usage.cacheRead  ?? 0;
      u.cacheWriteTokens += m.usage.cacheWrite ?? 0;
      u.totalCostUsd     += m.usage.cost?.total ?? 0;
    }
  }
  return u;
}

export function lastAssistantMessage(msgs: any[]): any | undefined {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === 'assistant') return msgs[i];
  }
  return undefined;
}

export function hasAssistantText(msg: any): boolean {
  return extractText(msg?.content).trim().length > 0;
}

/**
 * 若有附件，在訊息後附加路徑提示，讓 AI 以 read 或專業工具讀取已驗證的共用檔案。
 * （委派時 shareFileIds 已由 delegate tool 自動帶入，不需提醒 AI 手動處理）
 */
export function appendAttachmentHint(message: string, attachments: any[]): string {
  if (!attachments || attachments.length === 0) return message;
  // delegate_agent may already place the resolved paths in the transported prompt.
  if (message.includes('[委派附件]')) return message;
  const list = attachments
    .map((a: any) => `  • ${a.originalName}  路徑：${a.containerPath}  MIME：${a.mimeType}`)
    .join('\n');
  return `${message}\n\n[附件] 以下使用者共用檔案已就緒，以 read 或對應專業工具讀取；產出直接寫入 Runtime 綁定的使用者目錄：\n${list}`;
}
