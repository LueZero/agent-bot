import fs from 'fs/promises';
import path from 'path';
import { isValidSessionId } from './session-id.js';

export class SessionTombstones {
  private ids = new Set<string>();
  private persisted = new Set<string>();
  private pending = new Map<string, Promise<void>>();
  private persistence = Promise.resolve();
  readonly ready: Promise<void>;

  constructor(private readonly filePath: string) {
    this.ready = this.load();
  }

  has(sessionId: string): boolean {
    return this.ids.has(sessionId);
  }

  async add(sessionId: string): Promise<void> {
    if (!isValidSessionId(sessionId)) throw new Error('Invalid session ID');
    this.ids.add(sessionId);
    const pending = this.pending.get(sessionId);
    if (pending) return pending;
    if (this.persisted.has(sessionId)) return;
    const next = this.persistence.then(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.appendFile(this.filePath, `${sessionId}\n`, 'utf8');
      this.persisted.add(sessionId);
    });
    this.pending.set(sessionId, next);
    this.persistence = next.catch(error => console.error('[SessionTombstones] Persistence failed:', error));
    try {
      await next;
    } finally {
      if (this.pending.get(sessionId) === next) this.pending.delete(sessionId);
    }
  }

  private async load(): Promise<void> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (raw && !raw.endsWith('\n')) {
      const lastLineEnd = raw.lastIndexOf('\n') + 1;
      await fs.truncate(this.filePath, lastLineEnd);
      raw = raw.slice(0, lastLineEnd);
    }
    const deleted = raw.split(/\r?\n/).filter(Boolean);
    if (deleted.some(id => !isValidSessionId(id))) throw new Error(`Invalid deleted session ledger in ${this.filePath}`);
    this.ids = new Set(deleted);
    this.persisted = new Set(deleted);
  }
}
