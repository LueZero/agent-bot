import type { PromptRunState } from '../runtime-policy.js';

export function publicResponseGuidance(run: PromptRunState): string {
  if (run.response.delegatedRun) return '';

  if (run.taskMode === 'analysis' && !run.verificationExpected) {
    return [
      '[Response Policy]',
      'Answer directly and finish with non-empty user-visible text.',
      'Internal thinking is not a substitute for the final answer.',
    ].join('\n');
  }

  return [
    '[Response Policy]',
    'Before meaningful tool batches, briefly tell the user what you will inspect or do and why.',
    'After important evidence, changes, or errors, briefly state what was learned and the next action.',
    'Keep these public progress updates concise and do not expose hidden chain-of-thought.',
    'Report validation that was actually performed; do not infer success from tool names or planned steps.',
    'Always finish with non-empty user-visible text summarizing the result and any known limitations.',
  ].join('\n');
}

export const FINALIZATION_PROMPT = [
  '[Finalization]',
  'Return a concise final answer now.',
  'Do not call tools.',
  'Summarize completed work, validation that was actually performed, failures, and remaining limitations.',
  'The answer must contain non-empty user-visible text.',
].join('\n');
