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

/** Archived or being deleted: history stays readable, but no new work may start. */
export function isSessionClosed(record: Pick<SessionRecord, 'status'>): boolean {
  return record.status === 'archived' || record.status === 'deleting';
}

export class SessionStore {
  private sessions = new Map<string, SessionRecord>();
  private persistence = Promise.resolve();
  /** False when no index existed; startup sweeps must not treat that as "no live sessions". */
  indexLoaded = false;

  async recordRun(sessionId: string, runId: string, record: object): Promise<void> {
    if (!isValidSessionId(sessionId) || !RUN_ID_PATTERN.test(runId)) throw new Error('Invalid run identity');
    const directory = path.join(SESSION_ROOT, 'runs', sessionId);
    await fs.mkdir(directory, { recursive: true });
    const filename = path.join(directory, `${runId}.json`);
    const temporary = `${filename}.${nanoid(8)}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(record), 'utf8');
    await fs.rename(temporary, filename);
  }

  async readRun(sessionId: string, runId: string): Promise<Record<string, unknown>> {
    if (!isValidSessionId(sessionId) || !RUN_ID_PATTERN.test(runId)) throw new Error('Invalid run identity');
    return JSON.parse(await fs.readFile(path.join(SESSION_ROOT, 'runs', sessionId, `${runId}.json`), 'utf8')) as Record<string, unknown>;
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

  async setRemoteOrchestrator(sessionId: string, agentId: string, remoteOrchestrator: string): Promise<void> {
    const record = this.getByAgent(sessionId, agentId);
    if (!record) throw new Error('Session routing record not found');
    record.remoteOrchestrator = remoteOrchestrator;
    await this._persist();
  }

  private _key(sessionId: string, agentId: string): string {
    return `${sessionId}:${agentId}`;
  }

  async init(): Promise<void> {
    await fs.mkdir(SESSION_ROOT, { recursive: true });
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
    agentId: string;
    agentEndpoint?: string;
    remoteOrchestrator?: string;
    originOrchestrator?: string;
    mode?: SessionRecord['mode'];
    parentSessionId?: string;
    parentAgentId?: string;
    legacySharedSession?: boolean;
  }): Promise<SessionRecord> {
    const sessionId = params.sessionId ?? nanoid(16);
    if (!isValidSessionId(sessionId)) throw new Error('Invalid session ID');
    const record: SessionRecord = {
      sessionId,
      userId: params.userId,
      agentId: params.agentId,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      status: 'active',
      mode: params.mode ?? 'direct',
      parentSessionId: params.parentSessionId,
      parentAgentId: params.parentAgentId,
      legacySharedSession: params.legacySharedSession,
      turnCount: 0,
      tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalCostUsd: 0 },
      agentEndpoint: params.agentEndpoint,
      remoteOrchestrator: params.remoteOrchestrator,
      ...(params.originOrchestrator ? { originOrchestrator: params.originOrchestrator } : {}),
    };
    this.sessions.set(this._key(sessionId, params.agentId), record);
    await this._persist();
    return record;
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
  getTree(sessionId: string): SessionRecord[] {
    const records: SessionRecord[] = [];
    const pending = [sessionId];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const currentId = pending.pop()!;
      if (visited.has(currentId)) continue;
      visited.add(currentId);
      const currentRecords = this.getAllBySessionId(currentId);
      records.push(...currentRecords);
      for (const record of this.sessions.values()) {
        if (record.parentSessionId === currentId && !visited.has(record.sessionId)) {
          pending.push(record.sessionId);
        }
      }
    }
    return records;
  }

  /** 列出特定使用者的所有 session 記錄（含委派建立的子記錄） */
  listByUser(userId: string): SessionRecord[] {
    return Array.from(this.sessions.values())
      .filter((s) => s.userId === userId)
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
  async delete(sessionId: string): Promise<void> {
    const tree = this.getTree(sessionId);
    const treeKeys = new Set(tree.map(r => this._key(r.sessionId, r.agentId)));
    const keys = [...treeKeys];
    if (keys.length === 0) return;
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
  async markDeleting(sessionId: string): Promise<SessionRecord[]> {
    const tree = this.getTree(sessionId);
    if (!tree.length) return tree;
    const now = Date.now();
    for (const record of tree) {
      record.status = 'deleting';
      if (record.sessionId === sessionId) record.deletion ??= { requestedAt: now, attempts: 0 };
    }
    await this._persist();
    return tree;
  }

  async recordDeletionAttempt(sessionId: string, failures: string[]): Promise<void> {
    const roots = this.getAllBySessionId(sessionId).filter(record => record.deletion);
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
      if (!record.deletion || seen.has(record.sessionId)) return false;
      seen.add(record.sessionId);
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
