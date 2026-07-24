import type { PromptRunState } from '../runtime-policy.js';

interface ContentBlockLike {
  type?: string;
  text?: unknown;
}

interface MessageLike {
  role?: string;
  content?: unknown;
}

export interface EmptyFinalFailure {
  code: 'EMPTY_FINAL_RESPONSE';
  message: string;
  finalization: {
    attempted: boolean;
  };
}

function contentBlocks(content: unknown): ContentBlockLike[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content)
    ? content.filter((block): block is ContentBlockLike => Boolean(block && typeof block === 'object'))
    : [];
}

function containsToolCall(message: MessageLike): boolean {
  return message.role === 'assistant'
    && contentBlocks(message.content).some(block => block.type === 'toolCall');
}

function containsDisplayableText(message: MessageLike): boolean {
  return message.role === 'assistant'
    && contentBlocks(message.content).some(
      block => block.type === 'text'
        && typeof block.text === 'string'
        && block.text.trim().length > 0,
    );
}

/**
 * A final is only text emitted after the final tool-call/result boundary.
 * Text before a later tool call is public commentary, not task completion.
 */
export function hasDisplayableFinal(messages: MessageLike[]): boolean {
  let lastToolBoundary = -1;
  for (let index = 0; index < messages.length; index++) {
    if (messages[index]?.role === 'toolResult' || containsToolCall(messages[index])) {
      lastToolBoundary = index;
    }
  }

  return messages
    .slice(lastToolBoundary + 1)
    .some(containsDisplayableText);
}

export function emptyFinalFailure(run: PromptRunState | undefined): EmptyFinalFailure | undefined {
  if (!run || run.response.delegatedRun || run.response.displayableFinalObserved) return undefined;
  return {
    code: 'EMPTY_FINAL_RESPONSE',
    message: 'The agent completed processing but did not produce a user-visible final answer.',
    finalization: {
      attempted: run.response.finalizationAttempted,
    },
  };
}
