import { AgentCard } from '@a2a-js/sdk';
import { ClientFactory, RestTransportFactory } from '@a2a-js/sdk/client';
import { A2A_SHARED_SECRET } from '../config.js';
import { StreamFailure } from '../utils/sse.js';

/** Validates an absolute HTTP(S) A2A address, optionally pinned to the Agent Card origin. */
export function a2aAddress(value: unknown, origin?: string): string {
  if (typeof value !== 'string' || /[\\#\x00-\x20\x7f]/.test(value) || !URL.canParse(value)) throw new StreamFailure('TARGET_INCOMPATIBLE', 'Invalid A2A endpoint');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || (origin && url.origin !== origin)) {
    throw new StreamFailure('TARGET_INCOMPATIBLE', 'A2A endpoint is outside the configured Agent Card origin');
  }
  return value.replace(/\/+$/, '');
}

export interface ResolvedAgentCard {
  cardUrl: string;
  card: AgentCard;
  /** HTTP+JSON A2A 1.0 interface, pinned to the Card origin. */
  interfaceUrl: string;
}

function selectedInterface(card: AgentCard, origin: string) {
  const api = card.supportedInterfaces.find(item => item.protocolBinding === 'HTTP+JSON' && item.protocolVersion === '1.0');
  if (!api) throw new StreamFailure('TARGET_INCOMPATIBLE', 'Agent Card declares no HTTP+JSON A2A 1.0 interface');
  const url = a2aAddress(api.url, origin);
  if (new URL(url).search || api.tenant === '.' || api.tenant === '..')
    throw new StreamFailure('TARGET_INCOMPATIBLE', 'Invalid A2A interface or tenant');
  return { url, tenant: api.tenant };
}

/** Bound decoded HTTP bytes before handing the body to a JSON or SSE parser. */
export function boundedResponse(response: Response, limit: number, error: () => Error): Response {
  if (!response.body) return response;
  if (Number(response.headers.get('content-length')) > limit) {
    void response.body.cancel().catch(() => undefined);
    throw error();
  }
  let bytes = 0;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > limit) throw error();
      controller.enqueue(chunk);
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * Reads an Agent Card from an administrator-configured cardUrl. Redirects are refused and every endpoint the Card
 * declares must stay on the Card origin, so a Card cannot steer the shared service credential to another host.
 */
export async function fetchAgentCard(
  cardUrl: string,
  signal: AbortSignal,
  headers: Record<string, string> = { 'X-A2A-Secret': A2A_SHARED_SECRET },
): Promise<ResolvedAgentCard> {
  const url = a2aAddress(cardUrl);
  let response: Response;
  try {
    response = await fetch(url, {
      headers,
      redirect: 'error',
      credentials: 'omit',
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new StreamFailure('TARGET_UNAVAILABLE', `Agent Card is unreachable: ${String(error)}`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new StreamFailure('TARGET_UNAVAILABLE', `Agent Card returned HTTP ${response.status}`);
  }
  let card: AgentCard;
  try {
    const bounded = boundedResponse(response, 1024 * 1024, () => new StreamFailure('TARGET_INCOMPATIBLE', 'Agent Card exceeds the size limit'));
    card = AgentCard.fromJSON(await bounded.json());
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof StreamFailure) throw error;
    throw new StreamFailure('TARGET_INCOMPATIBLE', 'Agent Card is not valid JSON');
  }
  const api = selectedInterface(card, new URL(url).origin);
  if (card.capabilities?.extensions.some(item => item.required && !SUPPORTED_REQUIRED_EXTENSIONS.has(item.uri))) {
    throw new StreamFailure('TARGET_INCOMPATIBLE', 'Agent requires an unsupported A2A extension');
  }
  return { cardUrl: url, card, interfaceUrl: api.url };
}

/** Extensions this client can honour when a Card marks them required. */
const SUPPORTED_REQUIRED_EXTENSIONS = new Set(['urn:agent-bot:session:v1']);

/** Re-creates a minimal Card around an already validated interface, so the SDK never re-resolves endpoints. */
export function pinnedCard(name: string, interfaceUrl: string, streaming = true, tenant = ''): AgentCard {
  return AgentCard.fromJSON({
    name,
    description: '',
    version: '1',
    supportedInterfaces: [{ url: interfaceUrl, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0', tenant }],
    capabilities: { streaming },
    defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'], skills: [],
  });
}

export function createPeerClient(target: ResolvedAgentCard, adapt?: (response: Response) => Response) {
  const origin = new URL(a2aAddress(target.cardUrl)).origin;
  const api = selectedInterface(target.card, origin);
  if (api.url !== target.interfaceUrl)
    throw new StreamFailure('TARGET_INCOMPATIBLE', 'Invalid or changed A2A interface');
  return new ClientFactory({
    preferredTransports: ['HTTP+JSON'],
    transports: [new RestTransportFactory({ fetchImpl: async (input, init) => {
      a2aAddress(input instanceof Request ? input.url : String(input), origin);
      const response = await fetch(input, { ...init, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' });
      return adapt ? adapt(response) : response;
    } })],
  }).createFromAgentCard(pinnedCard(target.card.name, api.url, target.card.capabilities?.streaming === true, api.tenant));
}
