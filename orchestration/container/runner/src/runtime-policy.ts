export interface PromptRunState {
  startedAt: number;
  promptChars: number;
  taskMode: 'execution' | 'analysis' | 'design';
  verificationExpected: boolean;
  verificationRetryQueued: boolean;
  budgetReminderQueued: boolean;
  turnCount: number;
  toolCallCount: number;
  consecutiveErrorKey: string;
  consecutiveErrorCount: number;
  repeatedCallCounts: Map<string, number>;
  abortReason?: 'MAX_TURNS' | 'MAX_TOOL_CALLS' | 'REPEATED_ERROR' | 'REPEATED_IDENTICAL_CALL';
}

export interface PromptRunHolder { promptRun?: PromptRunState }

export const SAMPLING_BY_TASK_MODE = {
  execution: { temperature: 0.1, topP: 1 },
  analysis: { temperature: 0.2, topP: 1 },
  design: { temperature: 0.3, topP: 1 },
} as const;

export const OUTPUT_TOKEN_LIMITS_BY_TASK_MODE = {
  execution: 8_192,
  analysis: 4_096,
  design: 4_096,
} as const;

export function classifyTaskMode(prompt: string): PromptRunState['taskMode'] {
  if (/(設計|架構|方案|比較|建議|腦力激盪|design|architecture|proposal|brainstorm)/i.test(prompt)) return 'design';
  if (/(修改|修正|新增|刪除|實作|執行|建立|寫入|測試|部署|fix|implement|edit|create|write|test|deploy)/i.test(prompt)) return 'execution';
  return 'analysis';
}

export function expectsProjectVerification(prompt: string): boolean {
  const projectTarget = /(目前|現有|這個|此專案|程式碼|設定|流程|檔案|路徑|API|資料庫|MQ|workspace|repository|repo|codebase|config|implementation|current)/i;
  const evidenceIntent = /(查看|檢查|確認|依據|分析|追查|比較|完整|實際|為什麼|差異|look|inspect|verify|check|trace|compare|actual|why)/i;
  return projectTarget.test(prompt) && evidenceIntent.test(prompt);
}

export const LOOP_POLICY = {
  softTurnReminder: 8,
  maxTurnsPerPrompt: 12,
  maxToolCallsPerPrompt: 18,
  maxConsecutiveSameError: 3,
  maxIdenticalCalls: 3,
} as const;

export const TOOL_OUTPUT_LIMITS: Record<string, number> = {
  grep: 8_000, find: 8_000, ls: 8_000,
  bash: 16_000, read: 24_000, read_shared_file: 24_000,
  delegate_agent: 32_000,
};
export const DEFAULT_TOOL_OUTPUT_LIMIT = 16_000;

export function beginPromptRun(entry: PromptRunHolder, prompt = ''): void {
  entry.promptRun = {
    startedAt: Date.now(),
    promptChars: prompt.length,
    taskMode: classifyTaskMode(prompt),
    verificationExpected: expectsProjectVerification(prompt),
    verificationRetryQueued: false,
    budgetReminderQueued: false,
    turnCount: 0,
    toolCallCount: 0,
    consecutiveErrorKey: '',
    consecutiveErrorCount: 0,
    repeatedCallCounts: new Map(),
  };
}

export function endPromptRun(entry: PromptRunHolder): void { entry.promptRun = undefined }

export function stableToolArgs(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableToolArgs).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map(k => `${JSON.stringify(k)}:${stableToolArgs(obj[k])}`).join(',')}}`;
  }
  if (typeof value === 'string' && value.length > 512)
    return JSON.stringify(`${value.slice(0, 256)}...[len=${value.length}]`);
  return JSON.stringify(value);
}

export function truncateToolText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const tailChars = Math.min(4_000, Math.floor(maxChars / 4));
  const headChars = maxChars - tailChars;
  return `${text.slice(0, headChars)}\n\n` +
    `[tool-output:truncated originalChars=${text.length} maxChars=${maxChars}]\n\n` +
    text.slice(-tailChars);
}
