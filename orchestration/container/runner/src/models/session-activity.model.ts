export interface ActiveContextActivity {
  messageCount: number;
  assistantCount: number;
  toolCallCount: number;
  toolResultCount: number;
  toolErrorCount: number;
}

export interface LastPromptActivity {
  turns: number;
  toolCalls: number;
  toolResults: number;
  toolErrors: number;
  maxTurns: number;
  maxToolCalls: number;
}

export interface SessionActivityStats {
  activeContextActivity: ActiveContextActivity;
  lastPromptActivity: LastPromptActivity | null;
}
