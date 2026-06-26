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
import { SESSION_ROOT, SESSION_MAX_AGE_DAYS } from '../config.js';
import type { SessionRecord, TokenUsage } from '../types.js';

const INDEX_FILE = path.join(SESSION_ROOT, 'sessions.json');

export class SessionStore {
  private sessions = new Map<string, SessionRecord>();

  private _key(sessionId: string, agentId: string): string {
    return `${sessionId}:${agentId}`;
  }

  async init(): Promise<void> {
    await fs.mkdir(SESSION_ROOT, { recursive: true });
    try {
      const raw = await fs.readFile(INDEX_FILE, 'utf-8');
      const records = JSON.parse(raw) as SessionRecord[];
      let skipped = 0;
      for (const r of records) {
        if (!r.userId) { skipped++; continue; }
        const agentId = r.agentId || 'unknown';
        this.sessions.set(this._key(r.sessionId, agentId), { ...r, agentId });
      }
      if (skipped > 0) {
        console.log(`[SessionStore] Dropped ${skipped} legacy session(s) with no userId`);
        await this._persist();
      }
      console.log(`[SessionStore] Loaded ${this.sessions.size} session record(s)`);
    } catch {
      // 首次啟動
    }
    await this._purgeExpired();
  }

  /** 建立新 session 記錄 */
  async create(params: {
    sessionId?: string;
    userId: string;
    agentId: string;
    agentEndpoint?: string;
    remoteOrchestrator?: string;
  }): Promise<SessionRecord> {
    const sessionId = params.sessionId ?? nanoid(16);
    const record: SessionRecord = {
      sessionId,
      userId: params.userId,
      agentId: params.agentId,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      status: 'active',
      turnCount: 0,
      tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalCostUsd: 0 },
      agentEndpoint: params.agentEndpoint,
      remoteOrchestrator: params.remoteOrchestrator,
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
    const keys = [...this.sessions.keys()].filter(k => k.startsWith(`${sessionId}:`));
    if (keys.length === 0) return;
    for (const k of keys) this.sessions.delete(k);
    await this._persist();
  }

  /** 刪除指定 sessionId + agentId 的單一記錄 */
  async deleteByAgent(sessionId: string, agentId: string): Promise<void> {
    const key = this._key(sessionId, agentId);
    if (!this.sessions.has(key)) return;
    this.sessions.delete(key);
    await this._persist();
  }

  /** 封存所有同 sessionId 的記錄 */
  async archive(sessionId: string): Promise<void> {
    let changed = false;
    for (const record of this.sessions.values()) {
      if (record.sessionId === sessionId) { record.status = 'archived'; changed = true; }
    }
    if (changed) await this._persist();
  }

  /**
   * 將指定代理人的 session 記錄標記為過期（runner in-memory 已遺失）。
   * 標記後下次 A2A 呼叫時 orchestrator 會自動重建 session。
   */
  async markStale(sessionId: string, agentId: string): Promise<void> {
    const record = this.sessions.get(this._key(sessionId, agentId));
    if (!record) return;
    record.status = 'archived';  // archived = 可重建
    await this._persist();
  }

  private async _persist(): Promise<void> {
    const records = Array.from(this.sessions.values());
    await fs.writeFile(INDEX_FILE, JSON.stringify(records, null, 2), 'utf-8');
  }

  private async _purgeExpired(): Promise<void> {
    const cutoff = Date.now() - SESSION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    let changed = false;
    for (const [key, record] of this.sessions) {
      if (record.lastActivityAt < cutoff && record.status === 'archived') {
        this.sessions.delete(key);
        changed = true;
      }
    }
    if (changed) await this._persist();
  }
}
