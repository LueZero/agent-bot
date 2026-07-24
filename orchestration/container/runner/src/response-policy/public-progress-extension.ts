import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

import type { PromptRunState } from '../runtime-policy.js';
import { publicResponseGuidance } from './response-policy.js';

/**
 * Adds user-visible progress guidance only. It does not decide whether a run
 * completed and does not participate in controlled finalization.
 */
export function makePublicProgressExtension(
  getRun: () => PromptRunState | undefined,
): ExtensionFactory {
  return (pi) => {
    pi.on('before_agent_start', event => {
      const run = getRun();
      if (!run || run.response.finalizationAttempted) return;
      const guidance = publicResponseGuidance(run);
      if (!guidance) return;
      return { systemPrompt: `${event.systemPrompt}\n\n${guidance}` };
    });
  };
}
