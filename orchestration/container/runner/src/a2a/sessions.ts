import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { StreamResponse } from '@a2a-js/sdk';
import { A2A_SHARED_SECRET, SESSIONS_DIR, STORAGE_DOMAIN_ID } from '../config.js';
import type { StorageBinding } from '../shared-storage.js';
import { mutateA2AStorage } from './storage-mutations.js';

export const SESSION_EXTENSION = 'urn:agent-bot:session:v1';
export type Scope = 'create' | 'read' | 'delete' | 'cancel' | 'send';
export interface SessionGrant {
  mode?: 'delegated';
  storageBinding?: StorageBinding;
  issuer: string;
  subject: string;
  userAccount?: string;
  audience: string;
  contextId: string;
  scope: Scope;
  expiresAt: number;
}
export class SessionError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
export function grantOwner(grant: SessionGrant): string {
  return managedOwnerId(grant.issuer, grant.subject);
}
export function managedOwnerId(issuer: string, subject: string): string {
  return `a2a-${createHash('sha256').update(`${issuer}\0${subject}`).digest('base64url')}`;
}
export function grantIdentity(grant: SessionGrant): string {
  return `${grantOwner(grant)}:${digest(grant.contextId)}`;
}
export function verifyGrant(token: string | undefined, agentId: string, scope: Scope): SessionGrant {
  if (!token || !A2A_SHARED_SECRET) throw new SessionError(401, 'SESSION_GRANT_REQUIRED');
  const pieces = token.split('.');
  if (pieces.length !== 2 || pieces.some(value => !/^[A-Za-z0-9_-]+$/.test(value))) {
    throw new SessionError(403, 'SESSION_GRANT_INVALID');
  }
  const expected = createHmac('sha256', A2A_SHARED_SECRET).update(pieces[0]).digest();
  const actual = Buffer.from(pieces[1], 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new SessionError(403, 'SESSION_GRANT_INVALID');
  }
  let grant: SessionGrant;
  try { grant = JSON.parse(Buffer.from(pieces[0], 'base64url').toString('utf8')); }
  catch { throw new SessionError(403, 'SESSION_GRANT_INVALID'); }
  if (!grant || typeof grant.issuer !== 'string' || !grant.issuer
    || typeof grant.subject !== 'string' || !grant.subject
    || (grant.userAccount !== undefined && (grant.scope !== 'send' || typeof grant.userAccount !== 'string'
      || !grant.userAccount || grant.userAccount.length > 200 || grant.userAccount.trim() !== grant.userAccount
      || /[\x00-\x1f\x7f]/.test(grant.userAccount)))
    || grant.issuer.includes('\0') || grant.subject.includes('\0')
    || typeof grant.contextId !== 'string' || !grant.contextId
    || (grant.mode !== undefined && (grant.mode !== 'delegated' || !['delete', 'read', 'cancel'].includes(grant.scope)))
    || grant.audience !== agentId || grant.scope !== scope
    || !Number.isFinite(grant.expiresAt) || grant.expiresAt <= Date.now()
    || grant.expiresAt > Date.now() + 300_000) {
    throw new SessionError(403, 'SESSION_GRANT_INVALID');
  }
  if (grant.storageBinding && (grant.storageBinding.storageDomainId !== STORAGE_DOMAIN_ID || typeof grant.storageBinding.storageUserId !== 'string' || !grant.storageBinding.storageUserId)) throw new SessionError(403, 'SESSION_STORAGE_MISMATCH');
  return grant;
}

export interface Operation {
  runId: string;
  fingerprint: string;
  taskId?: string;
  status: 'running' | 'completed' | 'failed' | 'canceled' | 'outcome_unknown';
  events: StreamResponse[];
  error?: string;
  stopConfirmed?: boolean;
}
export interface ManagedContext {
  mode?: 'delegated';
  legacyOwner?: string;
  storageBinding?: StorageBinding;
  contextId: string;
  owner: string;
  sessionId: string;
  status: 'creating' | 'active' | 'deleting' | 'deleted';
  operations: Record<string, Operation>;
}

// Sorted object keys make the fingerprint independent of JSON property ordering.
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter(key => (value as Record<string, unknown>)[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export class SessionJournal {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly contexts = new Map<string, ManagedContext | undefined>();
  constructor(readonly root = path.join(SESSIONS_DIR, 'a2a', 'contexts')) {}

  async transaction<T>(contextId: string, action: (context: ManagedContext | undefined) => Promise<T>): Promise<T> {
    const previous = this.locks.get(contextId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(async () => action(await this.load(contextId)));
    this.locks.set(contextId, current);
    try { return await current; }
    finally { if (this.locks.get(contextId) === current) this.locks.delete(contextId); }
  }

  async load(contextId: string): Promise<ManagedContext | undefined> {
    if (this.contexts.has(contextId)) return this.contexts.get(contextId);
    let context: ManagedContext;
    try { context = JSON.parse(await fs.readFile(this.filename(contextId), 'utf8')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.contexts.set(contextId, undefined);
      return undefined;
    }
    for (const operation of Object.values(context.operations)) {
      if (operation.status === 'running') {
        operation.status = 'outcome_unknown';
        operation.error = 'A2A_OUTCOME_UNKNOWN: Runner restarted; operation will not be executed again';
      }
    }
    await this.save(context);
    return context;
  }

  async save(context: ManagedContext): Promise<void> {
    return mutateA2AStorage(path.dirname(this.root), async () => {
      await fs.mkdir(this.root, { recursive: true });
      const filename = this.filename(context.contextId);
      const staging = `${filename}.${randomUUID()}.pending`;
      try {
        const file = await fs.open(staging, 'wx');
        try { await file.writeFile(JSON.stringify(context), 'utf8'); await file.sync(); }
        finally { await file.close(); }
        await fs.rename(staging, filename);
        if (process.platform !== 'win32') {
          const directory = await fs.open(this.root, 'r');
          try { await directory.sync(); } finally { await directory.close(); }
        }
      } finally { await fs.rm(staging, { force: true }); }
      this.contexts.set(context.contextId, context);
    });
  }

  owned(context: ManagedContext | undefined, grant: SessionGrant): ManagedContext {
    if (!context) throw new SessionError(404, 'SESSION_CONTEXT_NOT_FOUND');
    if (context.owner !== grantOwner(grant)) throw new SessionError(403, 'SESSION_OWNER_MISMATCH');
    if (context.mode !== grant.mode) throw new SessionError(403, 'SESSION_MODE_MISMATCH');
    if (canonical(context.storageBinding) !== canonical(grant.storageBinding)) throw new SessionError(403, 'SESSION_STORAGE_MISMATCH');
    return context;
  }

  private filename(contextId: string): string { return path.join(this.root, `${digest(contextId)}.json`); }
}
