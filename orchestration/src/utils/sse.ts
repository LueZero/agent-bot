import { StringDecoder } from 'node:string_decoder';

export class StreamFailure extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

export function isUnconfirmedRunEvent(event: Record<string, unknown>): boolean {
  return event.type === 'error'
    && (event.code === 'STOP_UNCONFIRMED' || event.stopConfirmed === false || event.recoverable === true);
}

/** A closed HTTP body is not proof that an agent completed its work. */
export async function consumeSSE(
  body: AsyncIterable<Buffer | string>,
  onEvent: (event: Record<string, unknown>) => void | Promise<void>,
  terminalType = 'done',
): Promise<void> {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let terminal = false;
  const line = async (value: string) => {
    if (!value.startsWith('data:')) return;
    let event: unknown;
    try {
      event = JSON.parse(value.slice(5).trim());
    } catch {
      throw new StreamFailure('STREAM_INVALID', 'Invalid JSON in agent event stream');
    }
    if (!event || typeof event !== 'object' || !('type' in event)) {
      throw new StreamFailure('STREAM_INVALID', 'Invalid agent event');
    }
    const data = event as Record<string, unknown>;
    if (data.type === terminalType || data.type === 'error' || data.type === 'delegation_error') terminal = true;
    await onEvent(data);
  };
  for await (const chunk of body) {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    if (buffer.length > 8 * 1024 * 1024) throw new StreamFailure('STREAM_INVALID', 'Agent event exceeds 8 MB');
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      await line(buffer.slice(0, end).replace(/\r$/, ''));
      buffer = buffer.slice(end + 1);
      if (terminal) return;
    }
  }
  buffer += decoder.end();
  if (buffer.trim()) await line(buffer);
  if (!terminal) throw new StreamFailure('STREAM_INCOMPLETE', `Agent stream ended without ${terminalType}`);
}
