import crypto from 'crypto';
import { DELEGATION_CAPABILITY_SECRET } from '../config.js';

export interface DelegationCapability {
  sessionId: string;
  agentId: string;
  userId: string;
  userAccount?: string;
  expiresAt: number;
  runId?: string;
  deadlineAt?: number;
}

function sign(payload: string): string {
  return crypto.createHmac('sha256', DELEGATION_CAPABILITY_SECRET)
    .update(payload)
    .digest('base64url');
}

export function issueDelegationCapability(
  capability: Omit<DelegationCapability, 'expiresAt'>,
  ttlMs?: number,
): string {
  const expiresAt = ttlMs === undefined
    ? capability.deadlineAt ?? Date.now() + 30 * 60 * 1000
    : Math.min(Date.now() + ttlMs, capability.deadlineAt ?? Infinity);
  const payload = Buffer.from(JSON.stringify({
    ...capability,
    expiresAt,
  } satisfies DelegationCapability)).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

export function verifyDelegationCapability(token: string): DelegationCapability | undefined {
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra) return undefined;
  const expected = sign(payload);
  const providedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (providedBuffer.length !== expectedBuffer.length
      || !crypto.timingSafeEqual(providedBuffer, expectedBuffer)) return undefined;

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as DelegationCapability;
    if (
      typeof parsed.sessionId !== 'string'
      || typeof parsed.agentId !== 'string'
      || typeof parsed.userId !== 'string'
      || (parsed.userAccount !== undefined && (typeof parsed.userAccount !== 'string' || !parsed.userAccount))
      || typeof parsed.expiresAt !== 'number'
      || parsed.expiresAt <= Date.now()
    ) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export function makeChildSessionId(parentSessionId: string, agentId: string): string {
  const encodedAgentId = Buffer.from(agentId, 'utf8').toString('base64url');
  return `${parentSessionId}~${encodedAgentId}`;
}

export function isValidSessionId(sessionId: string): boolean {
  return sessionId.length <= 192
    && /^[A-Za-z0-9_-]{1,128}(?:~[A-Za-z0-9_-]{1,64})*$/.test(sessionId);
}
