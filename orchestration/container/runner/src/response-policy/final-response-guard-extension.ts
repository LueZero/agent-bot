import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

import { agentLog } from '../logger.js';
import type { PromptRunState } from '../runtime-policy.js';
import { hasDisplayableFinal } from './response-finalizer.js';
import { FINALIZATION_PROMPT } from './response-policy.js';

/**
 * Owns the final-response invariant: classify final text from event order,
 * queue at most one hidden finalization turn, and block tools in that turn.
 */
export function makeFinalResponseGuardExtension(
  sessionId: string,
  getRun: () => PromptRunState | undefined,
): ExtensionFactory {
  return (pi) => {
    pi.on('tool_call', () => {
      const run = getRun();
      if (!run?.response.finalizationAttempted) return;
      return {
        block: true,
        reason: 'Finalization is text-only. Report the result without calling tools.',
      };
    });

    pi.on('agent_end', event => {
      const run = getRun();
      if (!run) return;

      if (hasDisplayableFinal(event.messages)) {
        run.response.displayableFinalObserved = true;
        return;
      }

      // Delegated runs intentionally finish through the existing handoff
      // protocol. Do not add another user-visible response to that transport.
      if (run.response.delegatedRun) return;

      if (!run.response.finalizationAttempted) {
        run.response.finalizationAttempted = true;
        agentLog('WARN', sessionId, 'final_response_guard:empty_final queued controlled finalization');
        pi.sendMessage(
          {
            customType: 'response-finalization',
            content: FINALIZATION_PROMPT,
            display: false,
            details: { reason: 'empty_final_response' },
          },
          { triggerTurn: true, deliverAs: 'followUp' },
        );
        return;
      }

      agentLog('ERROR', sessionId, 'final_response_guard:finalization_failed');
    });
  };
}
