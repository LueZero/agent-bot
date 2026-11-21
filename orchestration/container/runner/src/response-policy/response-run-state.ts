export interface ResponseRunState {
  delegatedRun: boolean;
  displayableFinalObserved: boolean;
  finalizationAttempted: boolean;
}

export function createResponseRunState(delegatedRun: boolean): ResponseRunState {
  return {
    delegatedRun,
    displayableFinalObserved: false,
    finalizationAttempted: false,
  };
}
