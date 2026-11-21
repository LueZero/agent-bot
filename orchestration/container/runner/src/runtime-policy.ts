import {
  createResponseRunState,
  type ResponseRunState,
} from './response-policy/response-run-state.js';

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
  recentCallKeys: string[];
  loopRecoveryReason?: 'REPEATED_ERROR' | 'REPEATED_IDENTICAL_CALL' | 'REPEATED_CALL_PATTERN';
  loopRecoveryBlockedKeys: string[];
  loopRecoveryViolations: number;
  abortReason?: 'MAX_TURNS' | 'MAX_TOOL_CALLS' | 'REPEATED_ERROR' | 'REPEATED_IDENTICAL_CALL' | 'REPEATED_CALL_PATTERN';
  response: ResponseRunState;
}

export interface PromptRunHolder { promptRun?: PromptRunState }

export const SAMPLING_BY_TASK_MODE = {
  execution: { temperature: 0.1, topP: 1 },
  analysis: { temperature: 0.2, topP: 1 },
  design: { temperature: 0.3, topP: 1 },
} as const;

export const OUTPUT_TOKEN_LIMITS_BY_TASK_MODE = {
  execution: 12_288,
  analysis: 8_192,
  design: 12_288,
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
  softTurnReminder: 80,
  maxTurnsPerPrompt: 100,
  // This is a last-resort safety ceiling. Repetition guards should stop loops first.
  maxToolCallsPerPrompt: 140,
  maxConsecutiveSameError: 3,
  maxConsecutiveIdenticalCalls: 3,
  // Backward-compatible name used by the tool hook.
  maxIdenticalCalls: 3,
  maxRepeatedPatternLength: 4,
  maxPatternRepeats: 3,
  // A repetition detector first asks the Agent to change approach. Only
  // repeatedly ignoring that intervention pauses the prompt.
  maxRecoveryViolations: 2,
} as const;

export function outputLimitForTaskMode(mode: PromptRunState['taskMode']): number {
  return OUTPUT_TOKEN_LIMITS_BY_TASK_MODE[mode];
}

/** Matches the compaction reserve so UI and runtime use the same denominator. */
export function calculateReservedContextTokens(contextWindow: number, maxOutputTokens: number): number {
  if (contextWindow <= 0) return 0;
  return contextWindow <= 32_768
    ? Math.max(Math.ceil(maxOutputTokens * 1.85), Math.floor(contextWindow * 0.30))
    : Math.ceil(maxOutputTokens * 1.20);
}

export function repeatedCallPattern(keys: string[]): { patternLength: number; repeats: number } | null {
  const maxPatternLength = Math.min(LOOP_POLICY.maxRepeatedPatternLength, Math.floor(keys.length / LOOP_POLICY.maxPatternRepeats));
  for (let size = 1; size <= maxPatternLength; size++) {
    const needed = size * LOOP_POLICY.maxPatternRepeats;
    const tail = keys.slice(-needed);
    const pattern = tail.slice(0, size);
    if (tail.every((key, index) => key === pattern[index % size])) {
      return { patternLength: size, repeats: LOOP_POLICY.maxPatternRepeats };
    }
  }
  return null;
}

export function beginPromptRun(entry: PromptRunHolder, prompt = '', delegatedRun = false): void {
  const taskMode = classifyTaskMode(prompt);
  const verificationExpected = expectsProjectVerification(prompt);
  entry.promptRun = {
    startedAt: Date.now(),
    promptChars: prompt.length,
    taskMode,
    verificationExpected,
    verificationRetryQueued: false,
    budgetReminderQueued: false,
    turnCount: 0,
    toolCallCount: 0,
    consecutiveErrorKey: '',
    consecutiveErrorCount: 0,
    repeatedCallCounts: new Map(),
    recentCallKeys: [],
    loopRecoveryBlockedKeys: [],
    loopRecoveryViolations: 0,
    response: createResponseRunState(delegatedRun),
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
