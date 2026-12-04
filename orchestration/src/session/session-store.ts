/**
 * SessionStore
 *
 * 持久化會話記錄（metadata）。
 * Map key = `${sessionId}:${agentId}`
 * 同一個 sessionId 可有多筆記錄（主代理人 + 委派代理人各自獨立一筆）。
 */

import fs from 'fs/promises';
import path from 'path';
import { nanoid } from 'nanoid';
import { SESSION_ROOT } from '../config.js';
import type { SessionRecord, TokenUsage } from '../types.js';
import { isValidSessionId } from '../orchestrator/delegation-capability.js';
import { RUN_ID_PATTERN } from '../utils/request-lifecycle.js';

const INDEX_FILE = path.join(SESSION_ROOT, 'sessions.json');
const DELETED_SESSIONS_FILE = path.join(SESSION_ROOT, 'deleted-sessions.log');

/** Archived or being deleted: history stays readable, but no new work may start. */
export function isSessionClosed(record: Pick<SessionRecord, 'status'>): boolean {
  return record.status === 'archived' || record.status === 'deleting';
}

export class SessionStore {
  private sessions = new Map<string, SessionRecord>();
  private persistence = Promise.resolve();
  private deletedSessions = new Set<string>();
  private persistedDeletedSessions = new Set<string>();
  private pendingTombstones = new Map<string, Promise<void>>();
  private readonly pendingRunWrites = new Map<string, Promise<void>>();
  private deletedSessionsPersistence = Promise.resolve();
  /** False when no index existed; startup sweeps must not treat that as "no live sessions". */
  indexLoaded = false;

  async recordRun(sessionId: string, runId: string, record: object): Promise<void> {
    const previous = this.pendingRunWrites.get(sessionId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(() => this.writeRun(sessionId, runId, record));
    this.pendingRunWrites.set(sessionId, current);
    try { await current; }
    finally { if (this.pendingRunWrites.get(sessionId) === current) this.pendingRunWrites.delete(sessionId); }
  }

  private async writeRun(sessionId: string, runId: string, record: object): Promise<void> {
    if (!isValidSessionId(sessionId) || !RUN_ID_PATTERN.test(runId)) throw new Error('Invalid run identity');
    const checkA2AOwner = () => {
      if (this.wasDeleted(sessionId)) throw new Error('Session was deleted');
      const owner = 'agentId' in record && typeof record.agentId === 'string' ? this.getByAgent(sessionId, record.agentId) : this.get(sessionId);
      if (owner && isSessionClosed(owner)) throw new Error('Session was closed');
      if ('transport' in record && record.transport === 'a2a' && !owner) throw new Error('A2A Session was closed');
    };
    checkA2AOwner();
    const directory = path.join(SESSION_ROOT, 'runs', sessionId);
    await fs.mkdir(directory, { recursive: true });
    const filename = path.join(directory, `${runId}.json`);
    const temporary = `${filename}.${nanoid(8)}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(record), 'utf8');
    try { checkA2AOwner(); }
    catch (error) {
      await fs.rm(temporary, { force: true });
      throw error;
    }
    await fs.rename(temporary, filename);
  }

  async readRun(sessionId: string, runId: string): Promise<Record<string, unknown>> {
    if (!isValidSessionId(sessionId) || !RUN_ID_PATTERN.test(runId)) throw new Error('Invalid run identity');
    return JSON.parse(await fs.readFile(path.join(SESSION_ROOT, 'runs', sessionId, `${runId}.json`), 'utf8')) as Record<string, unknown>;
  }

  /** Selected Session and target Agent only; no AgentSession is loaded. */
  async sessionRuns(sessionId: string, agentId: string): Promise<Array<Record<string, unknown> & { runId: string }>> {
    if (!isValidSessionId(sessionId)) throw new Error('Invalid Session identity');
    let files: string[];
    try { files = await fs.readdir(path.join(SESSION_ROOT, 'runs', sessionId)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    const found: Array<Record<string, unknown> & { runId: string }> = [];
    for (const file of files) {
      const runId = file.endsWith('.json') ? file.slice(0, -5) : '';
      if (!RUN_ID_PATTERN.test(runId)) continue;
      let record: Record<string, unknown>;
      try { record = await this.readRun(sessionId, runId); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      const targetAgentId = record.agentId ?? record.toAgentId;
      if (targetAgentId && targetAgentId !== agentId) continue;
      found.push({ ...record, runId });
    }
    return found;
  }

  async pendingSessionRuns(sessionId: string, agentId: string): Promise<Array<Record<string, unknown> & { runId: string }>> {
    return (await this.sessionRuns(sessionId, agentId)).filter(record => ['running', 'cancelling', 'unknown'].includes(String(record.status)));
  }

  /** Promotes a recorded running Run to the terminal outcome the target reported or confirmed. */
  async finishRun(sessionId: string, runId: string, outcome: { status: 'done' | 'error'; errorCode?: string; errorMessage?: string }): Promise<void> {
    let record: Record<string, unknown>;
    try {
      record = await this.readRun(sessionId, runId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (record.status !== 'running') return;
    await this.recordRun(sessionId, runId, { ...record, ...outcome, finishedAt: Date.now() });
  }

  /** Run records still marked running; unreadable files are skipped and left to the startup sweep. */
  async runningRuns(): Promise<Array<{ sessionId: string; runId: string; record: Record<string, unknown> }>> {
    const runsRoot = path.join(SESSION_ROOT, 'runs');
    const found: Array<{ sessionId: string; runId: string; record: Record<string, unknown> }> = [];
    let sessionIds: string[];
    try { sessionIds = await fs.readdir(runsRoot); } catch { return found; }
    for (const sessionId of sessionIds) {
      let files: string[];
      try { files = await fs.readdir(path.join(runsRoot, sessionId)); } catch { continue; }
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const runId = file.slice(0, -'.json'.length);
        try {
          const record = await this.readRun(sessionId, runId);
          if (record.status === 'running') found.push({ sessionId, runId, record });
        } catch { /* removed concurrently or not a Run record */ }
      }
    }
    return found;
  }

  async bindA2ACleanup(sessionId: string, agentId: string, binding: SessionRecord['a2aCleanup'], deleting = false): Promise<void> {
    const record = this.getByAgent(sessionId, agentId);
    if (!record || (!deleting && (this.wasDeleted(sessionId) || isSessionClosed(record)))) throw new Error('Session was closed');
    record.a2aCleanup = binding;
    await this._persist();
  }

  async activateA2ASession(sessionId: string, agentId: string): Promise<void> {
    const record = this.getByAgent(sessionId, agentId);
    if (!record || isSessionClosed(record)) throw new Error('Session is unavailable or closed');
    record.status = 'active';
    await this._persist();
  }

  async updateA2AUsage(sessionId: string, agentId: string, turnCount: number, usage: TokenUsage): Promise<void> {
    const record = this.getByAgent(sessionId, agentId);
    if (!record || isSessionClosed(record) || turnCount < record.turnCount) return;
    record.turnCount = turnCount;
    record.tokenUsage = usage;
    record.lastActivityAt = Date.now();
    await this._persist();
  }

  async sealExecutionContext(sessionId: string, agentId: string, delegated = false): Promise<void> {
    const record = this.getByAgent(sessionId, agentId);
    if (!record || (delegated ? record.mode !== 'delegated' : !record.executionContext)) throw new Error('Remote execution context index is unavailable');
    record.status = 'deleting';
    await this._persist();
  }

  private _key(sessionId: string, agentId: string): string {
    return `${sessionId}:${agentId}`;
  }

  async init(): Promise<void> {
    await fs.mkdir(SESSION_ROOT, { recursive: true });
    try {
      let contents = await fs.readFile(DELETED_SESSIONS_FILE, 'utf-8');
      if (contents && !contents.endsWith('\n')) {
        const lastLineEnd = contents.lastIndexOf('\n') + 1;
        await fs.truncate(DELETED_SESSIONS_FILE, lastLineEnd);
        contents = contents.slice(0, lastLineEnd);
      }
      const ids = contents.split(/\r?\n/).filter(Boolean);
      if (ids.some(id => !isValidSessionId(id))) throw new Error(`Invalid deleted session ledger in ${DELETED_SESSIONS_FILE}`);
      this.deletedSessions = new Set(ids);
      this.persistedDeletedSessions = new Set(ids);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    try {
      const raw = await fs.readFile(INDEX_FILE, 'utf-8');
      const records: unknown = JSON.parse(raw);
      if (!Array.isArray(records)) {
        throw new Error(`Invalid session index format: expected an array in ${INDEX_FILE}`);
      }
      let skipped = 0;
      let normalized = false;
      const bySessionId = new Map<string, SessionRecord[]>();
      for (const value of records) {
        const candidate = value && typeof value === 'object'
          ? value as Record<string, unknown>
          : undefined;
        if (
          !candidate
          || typeof candidate.sessionId !== 'string'
          || !isValidSessionId(candidate.sessionId)
          || typeof candidate.agentId !== 'string'
          || typeof candidate.userId !== 'string'
          || !candidate.userId
        ) {
          skipped++;
          continue;
        }
        const r = candidate as unknown as SessionRecord;
        normalized = normalized || !r.mode;
        if ('remoteOrchestrator' in candidate) {
          // Removed routing: such records stay visible and locally deletable; their remote data needs manual cleanup.
          delete (r as unknown as Record<string, unknown>).remoteOrchestrator;
          normalized = true;
          console.warn(`[SessionStore] Session ${r.sessionId}/${r.agentId} used removed remoteOrchestrator routing; remote data must be cleaned up manually`);
        }
        const group = bySessionId.get(r.sessionId) ?? [];
        group.push(r);
        bySessionId.set(r.sessionId, group);
      }
      for (const [sessionId, group] of bySessionId) {
        const root = group[0];
        for (const [index, r] of group.entries()) {
          const agentId = r.agentId;
          const legacySharedSession = !r.mode && group.length > 1 && index > 0;
          this.sessions.set(this._key(sessionId, agentId), {
            ...r,
            agentId,
            mode: r.mode ?? (legacySharedSession ? 'legacy' : 'direct'),
            ...(legacySharedSession ? {
              legacySharedSession: true,
              parentSessionId: sessionId,
              parentAgentId: root.agentId,
            } : {}),
          });
        }
      }
      if (skipped > 0 || normalized) {
        console.log(`[SessionStore] Normalized session index; skipped ${skipped} invalid record(s)`);
        await this._persist();
      }
      console.log(`[SessionStore] Loaded ${this.sessions.size} session record(s)`);
      this.indexLoaded = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (this.indexLoaded) await this._sweepRuns();
  }

  /** 建立新 session 記錄 */
  async create(params: {
    sessionId?: string;
    userId: string;
    storageUserId?: string;
    agentId: string;
    agentEndpoint?: string;
    a2aCardUrl?: string;
    a2a?: SessionRecord['a2a'];
    status?: SessionRecord['status'];
    executionContext?: boolean;
    voiceContext?: boolean;
    originOrchestrator?: string;
    mode?: SessionRecord['mode'];
    parentSessionId?: string;
    parentAgentId?: string;
    legacySharedSession?: boolean;
  }): Promise<SessionRecord> {
    const sessionId = params.sessionId ?? nanoid(16);
    if (!isValidSessionId(sessionId)) throw new Error('Invalid session ID');
    if (this.wasDeleted(sessionId)) throw new Error('Session ID was already deleted');
    const record: SessionRecord = {
      sessionId,
      userId: params.userId,
      ...(params.storageUserId ? { storageUserId: params.storageUserId } : {}),
      agentId: params.agentId,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      status: params.status ?? 'active',
      mode: params.mode ?? 'direct',
      parentSessionId: params.parentSessionId,
      parentAgentId: params.parentAgentId,
      legacySharedSession: params.legacySharedSession,
      turnCount: 0,
      tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalCostUsd: 0 },
      agentEndpoint: params.agentEndpoint,
      a2aCardUrl: params.a2aCardUrl,
      a2a: params.a2a,
      executionContext: params.executionContext,
      voiceContext: params.voiceContext,
      ...(params.originOrchestrator ? { originOrchestrator: params.originOrchestrator } : {}),
    };
    this.sessions.set(this._key(sessionId, params.agentId), record);
    await this._persist();
    return record;
  }

  wasDeleted(sessionId: string): boolean {
    return this.deletedSessions.has(sessionId);
  }

  async markDeleted(sessionId: string): Promise<void> {
    if (!isValidSessionId(sessionId)) throw new Error('Invalid session ID');
    this.deletedSessions.add(sessionId);
    const pending = this.pendingTombstones.get(sessionId);
    if (pending) return pending;
    if (this.persistedDeletedSessions.has(sessionId)) return;
    const next = this.deletedSessionsPersistence.then(async () => {
      await fs.appendFile(DELETED_SESSIONS_FILE, `${sessionId}\n`, 'utf8');
      this.persistedDeletedSessions.add(sessionId);
    });
    this.pendingTombstones.set(sessionId, next);
    this.deletedSessionsPersistence = next.catch(error => console.error('[SessionStore] Deleted session persistence failed:', error));
    try {
      await next;
    } finally {
      if (this.pendingTombstones.get(sessionId) === next) this.pendingTombstones.delete(sessionId);
    }
  }

  /**
   * 根據 sessionId 取得任一記錄（通常是主記錄）。
   * 若需要特定代理人，請用 getByAgent。
   */
  get(sessionId: string): SessionRecord | undefined {
    for (const record of this.sessions.values()) {
      if (record.sessionId === sessionId) return record;
    }
    return undefined;
  }

  /** 根據 sessionId + agentId 精確取得記錄 */
  getByAgent(sessionId: string, agentId: string): SessionRecord | undefined {
    return this.sessions.get(this._key(sessionId, agentId));
  }

  /** 取得所有共用此 sessionId 的記錄 */
  getAllBySessionId(sessionId: string): SessionRecord[] {
    const result: SessionRecord[] = [];
    for (const record of this.sessions.values()) {
      if (record.sessionId === sessionId) result.push(record);
    }
    return result;
  }

  /** 取得某個 Session 及其所有委派子孫記錄。 */
  getTree(sessionId: string, userId = this.get(sessionId)?.userId): SessionRecord[] {
    const records: SessionRecord[] = [];
    const pending = [sessionId];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const currentId = pending.pop()!;
      if (visited.has(currentId)) continue;
      visited.add(currentId);
      const currentRecords = this.getAllBySessionId(currentId).filter(record => record.userId === userId);
      records.push(...currentRecords);
      for (const record of this.sessions.values()) {
        if (record.parentSessionId === currentId && record.userId === userId
          && currentRecords.some(parent => !record.parentAgentId || record.parentAgentId === parent.agentId)
          && !visited.has(record.sessionId)) {
          pending.push(record.sessionId);
        }
      }
    }
    return records;
  }

  /** 列出特定使用者的所有 session 記錄（含委派建立的子記錄） */
  listByUser(userId: string): SessionRecord[] {
    return Array.from(this.sessions.values())
      .filter((s) => s.userId === userId && !s.executionContext)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  /** 更新 token 使用量與活動時間 */
  async updateUsage(sessionId: string, agentId: string, usage: Partial<TokenUsage>): Promise<void> {
    const record = this.sessions.get(this._key(sessionId, agentId)) ?? this.get(sessionId);
    if (!record) return;
    Object.assign(record.tokenUsage, usage);
    record.lastActivityAt = Date.now();
    record.turnCount += 1;
    await this._persist();
  }

  /** 刪除此 sessionId 的所有記錄（主記錄 + 所有委派子記錄） */
  async delete(sessionId: string, userId?: string): Promise<void> {
    const tree = this.getTree(sessionId, userId);
    const treeKeys = new Set(tree.map(r => this._key(r.sessionId, r.agentId)));
    const keys = [...treeKeys];
    if (keys.length === 0) return;
    const ids = [...new Set(tree.map(record => record.sessionId))];
    await Promise.all(ids.map(id => this.markDeleted(id)));
    await Promise.all(ids.map(id => this.pendingRunWrites.get(id)?.catch(() => undefined)));
    for (const k of keys) this.sessions.delete(k);
    await this._persist();
    for (const id of new Set(tree.map(record => record.sessionId))) {
      await fs.rm(path.join(SESSION_ROOT, 'runs', id), { recursive: true, force: true });
    }
  }

  /** 刪除指定 sessionId + agentId 的單一記錄 */
  async deleteByAgent(sessionId: string, agentId: string): Promise<void> {
    const key = this._key(sessionId, agentId);
    if (!this.sessions.has(key)) return;
    this.sessions.delete(key);
    await this._persist();
  }

  /** Marks a delegated child as used, so an idle-orphan purge never removes one that is still being delegated to. */
  async touch(sessionId: string, agentId: string): Promise<void> {
    const record = this.sessions.get(this._key(sessionId, agentId));
    if (!record) return;
    record.lastActivityAt = Date.now();
    await this._persist();
  }

  /** Delegated records whose parent is not on this node and that have not been used since the cutoff. */
  orphanedDelegations(cutoff: number): SessionRecord[] {
    return [...this.sessions.values()].filter(record =>
      record.mode === 'delegated'
      && record.parentSessionId
      && record.status !== 'deleting'
      && !this.get(record.parentSessionId)
      && record.lastActivityAt < cutoff);
  }

  /**
   * Durably accepts the deletion of a session tree before any target is contacted, so a crash or a
   * failed target leaves a retryable record instead of a half-deleted, still-usable conversation.
   */
  async markDeleting(sessionId: string, userId?: string): Promise<SessionRecord[]> {
    const tree = this.getTree(sessionId, userId);
    if (!tree.length) return tree;
    const now = Date.now();
    for (const record of tree) {
      record.status = 'deleting';
      if (record.sessionId === sessionId) record.deletion ??= { requestedAt: now, attempts: 0 };
    }
    await this._persist();
    return tree;
  }

  async recordDeletionAttempt(sessionId: string, failures: string[], userId?: string): Promise<void> {
    const roots = this.getAllBySessionId(sessionId).filter(record => record.deletion && (!userId || record.userId === userId));
    if (!roots.length) return;
    for (const record of roots) {
      record.deletion = {
        ...record.deletion!,
        attempts: record.deletion!.attempts + 1,
        lastAttemptAt: Date.now(),
        failures: failures.slice(0, 10).map(failure => failure.slice(0, 300)),
      };
    }
    await this._persist();
  }

  /** Session trees whose deletion was accepted but not yet confirmed by every target. */
  pendingDeletions(): SessionRecord[] {
    const seen = new Set<string>();
    return [...this.sessions.values()].filter(record => {
      const identity = record.sessionId + '\0' + record.userId;
      if (!record.deletion || seen.has(identity)) return false;
      seen.add(identity);
      return true;
    });
  }

  private async _persist(): Promise<void> {
    const records = Array.from(this.sessions.values());
    const snapshot = JSON.stringify(records, null, 2);
    const next = this.persistence.then(async () => {
      const temporary = `${INDEX_FILE}.${nanoid(8)}.tmp`;
      await fs.writeFile(temporary, snapshot, 'utf8');
      await fs.rename(temporary, INDEX_FILE);
    });
    this.persistence = next.catch(error => console.error('[SessionStore] Index persistence failed:', error));
    await next;
  }

  /** Removes Run records of deleted or never-indexed sessions and interrupted temporary writes. */
  private async _sweepRuns(): Promise<void> {
    for (const name of await fs.readdir(SESSION_ROOT)) {
      if (name.startsWith('sessions.json.') && name.endsWith('.tmp')) await fs.rm(path.join(SESSION_ROOT, name), { force: true });
    }
    const runsRoot = path.join(SESSION_ROOT, 'runs');
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(runsRoot, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    let removed = 0;
    for (const entry of entries) {
      const directory = path.join(runsRoot, entry.name);
      if (!entry.isDirectory() || !this.get(entry.name)) {
        await fs.rm(directory, { recursive: true, force: true });
        removed++;
        continue;
      }
      for (const file of await fs.readdir(directory)) {
        if (file.endsWith('.tmp')) await fs.rm(path.join(directory, file), { force: true });
      }
    }
    if (removed) console.log(`[SessionStore] Removed ${removed} orphaned Run record director(ies)`);
  }
}
