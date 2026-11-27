import { randomUUID } from 'node:crypto';

async function* readEvents(response) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame.split(/\r?\n/).find(line => line.startsWith('data:'))?.slice(5).trim();
        if (data) yield JSON.parse(data);
        boundary = buffer.indexOf('\n\n');
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function failed(statusText) {
  return { events: [], state: 4, statusText };
}

export async function startDelegation(baseUrl, envelope, headers = {}, signal = AbortSignal.timeout(30000)) {
  const runId = envelope.runId ?? randomUUID();
  const body = {
    ...envelope,
    runId,
    traceId: envelope.traceId ?? randomUUID(),
    depth: 0,
  };
  const url = `${baseUrl.replace(/\/+$/, '')}/a2a/delegations/stream`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    const text = await response.text();
    let message = text || `HTTP ${response.status}`;
    try {
      const payload = JSON.parse(text);
      message = `${payload.code ?? `HTTP_${response.status}`}: ${payload.error ?? text}`;
    } catch {}
    return { done: Promise.resolve(failed(message)), runId };
  }

  const done = (async () => {
    const events = [];
    try {
      for await (const event of readEvents(response)) events.push(event);
      if (signal.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
    } catch (error) {
      if (signal.aborted) {
        try {
          await fetch(`${baseUrl.replace(/\/+$/, '')}/a2a/delegations/${encodeURIComponent(runId)}/cancel`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify({ fromSessionId: body.fromSessionId }),
            signal: AbortSignal.timeout(2000),
          });
        } catch {}
      }
      throw error;
    }
    const terminal = events.findLast(event => event.type === 'delegation_error' || event.type === 'delegation_end');
    const statusText = terminal?.type === 'delegation_error'
      ? `${terminal.code ?? 'DELEGATION_FAILED'}: ${terminal.message ?? 'Delegation failed'}`
      : terminal?.result ?? '';
    return { events, state: terminal?.type === 'delegation_end' ? 3 : 4, statusText };
  })();
  return { done, runId };
}

export const delegationEvents = result => result.events;
