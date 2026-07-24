export interface ResponseRunState {
  delegatedRun: boolean;
  displayableFinalObserved: boolean;
  finalizationAttempted: boolean;
}

export function isDelegatedPrompt(prompt: string): boolean {
  return prompt.includes('[Delegation handoff protocol]');
}

export function createResponseRunState(prompt: string): ResponseRunState {
  return {
    delegatedRun: isDelegatedPrompt(prompt),
    displayableFinalObserved: false,
    finalizationAttempted: false,
  };
}
