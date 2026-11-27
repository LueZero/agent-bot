import { AgentCard } from '@a2a-js/sdk';
import { A2A_SHARED_SECRET } from '../config.js';
import { StreamFailure } from '../utils/sse.js';

/** Validates an absolute HTTP(S) A2A address, optionally pinned to the Agent Card origin. */
export function a2aAddress(value: unknown, origin?: string): string {
  if (typeof value !== 'string' || !URL.canParse(value)) throw new StreamFailure('TARGET_INCOMPATIBLE', 'Invalid A2A endpoint');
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

/**
 * Reads an Agent Card from an administrator-configured cardUrl. Redirects are refused and every endpoint the Card
 * declares must stay on the Card origin, so a Card cannot steer the shared service credential to another host.
 */
export async function fetchAgentCard(
  cardUrl: string,
  signal: AbortSignal,
  headers: Record<string, string> = {},
): Promise<ResolvedAgentCard> {
  const url = a2aAddress(cardUrl);
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { 'X-A2A-Secret': A2A_SHARED_SECRET, ...headers },
      redirect: 'error',
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new StreamFailure('TARGET_UNAVAILABLE', `Agent Card is unreachable: ${String(error)}`);
  }
  if (!response.ok) {
    await response.text().catch(() => undefined);
    throw new StreamFailure('TARGET_UNAVAILABLE', `Agent Card returned HTTP ${response.status}`);
  }
  let card: AgentCard;
  try { card = AgentCard.fromJSON(await response.json()); }
  catch { throw new StreamFailure('TARGET_INCOMPATIBLE', 'Agent Card is not valid JSON'); }
  const origin = new URL(url).origin;
  const api = card.supportedInterfaces.find(item => item.protocolBinding === 'HTTP+JSON' && item.protocolVersion === '1.0');
  if (!api) throw new StreamFailure('TARGET_INCOMPATIBLE', 'Agent Card declares no HTTP+JSON A2A 1.0 interface');
  if (card.capabilities?.extensions.some(item => item.required && !SUPPORTED_REQUIRED_EXTENSIONS.has(item.uri))) {
    throw new StreamFailure('TARGET_INCOMPATIBLE', 'Agent requires an unsupported A2A extension');
  }
  return { cardUrl: url, card, interfaceUrl: a2aAddress(api.url, origin) };
}

/** Extensions this client can honour when a Card marks them required. */
const SUPPORTED_REQUIRED_EXTENSIONS = new Set(['urn:agent-bot:session:v1']);

/** Re-creates a minimal Card around an already validated interface, so the SDK never re-resolves endpoints. */
export function pinnedCard(name: string, interfaceUrl: string): AgentCard {
  return AgentCard.fromJSON({
    name,
    description: '',
    version: '1',
    supportedInterfaces: [{ url: interfaceUrl, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }],
    capabilities: { streaming: true },
    defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'], skills: [],
  });
}
