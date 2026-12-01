import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Router } from 'express';
import { getUserId } from '../middleware/auth.js';
import { SESSION_ROOT } from '../config.js';
import type { SessionStore } from '../session/session-store.js';
import { emptySessionUiState, parseSessionUiStateRequest, applySessionUiStateRequest, type SessionUiState } from './ui-rules.js';

interface SavedUi { state: SessionUiState; names: Record<string, string>; previews?: Record<string, string> }
type KeepSession = (id: string) => boolean;
const queues = new Map<string, Promise<unknown>>();
const revisionFloor = new Map<string, number>();
const startupRevision = Date.now();
const emptyUi = (revision = startupRevision): SavedUi => ({ state: { ...emptySessionUiState(), revision, projectOrder: ['/workspace'] }, names: {} });
export function workspaceSessionId(agentId: string, sessionId: string) { return Buffer.from(agentId).toString('base64url') + '.' + sessionId; }
export function retainWorkspaceSession(sessions: SessionStore, id: string): boolean {
  const separator = id.indexOf('.');
  if (separator < 1) return false;
  const encoded = id.slice(0, separator), agent = Buffer.from(encoded, 'base64url').toString(), session = id.slice(separator + 1);
  if (Buffer.from(agent).toString('base64url') !== encoded || !session) return false;
  if (sessions.wasDeleted(session)) return false;
  const record = sessions.getByAgent(session, agent);
  return record ? record.status !== 'deleting' && !record.executionContext : !sessions.indexLoaded;
}
function sessionMaps(value: SavedUi): Array<Record<string, unknown>> {
  return [value.names, value.previews ?? {}, value.state.sessions, value.state.readAt ?? {}];
}
function prune(value: SavedUi, keep: KeepSession): number {
  let removed = 0;
  for (const entries of sessionMaps(value)) for (const id of Object.keys(entries)) if (!keep(id)) { delete entries[id]; removed++; }
  if (value.previews && !Object.keys(value.previews).length) delete value.previews;
  if (value.state.readAt && !Object.keys(value.state.readAt).length) delete value.state.readAt;
  return removed;
}
function hasPresentationData(value: SavedUi): boolean {
  return sessionMaps(value).some(entries => Object.keys(entries).length > 0)
    || Object.keys(value.state.projects).length > 0
    || Object.keys(value.state.projectNames ?? {}).length > 0
    || (value.state.projectOrder ?? []).some(key => key !== '/workspace');
}
/** Presentation data only. Every read, write and sweep shares a per-file queue. */
export class WorkspaceUiStore {
  constructor(readonly root = path.join(SESSION_ROOT, 'workspace-ui')) {}
  private file(user: string, agent: string) { return path.join(this.root, createHash('sha256').update(user + '\0' + agent).digest('hex') + '.json'); }
  private async load(filename: string): Promise<SavedUi> {
    try {
      const value = JSON.parse(await fs.readFile(filename, 'utf8'));
      const object = (entry: unknown) => !!entry && typeof entry === 'object' && !Array.isArray(entry);
      if (!object(value) || !object(value.state) || !object(value.state.sessions) || !object(value.state.projects) || !object(value.names)
        || value.state.version !== 1 || !Number.isSafeInteger(value.state.revision)
        || (value.previews !== undefined && !object(value.previews)) || (value.state.readAt !== undefined && !object(value.state.readAt))) throw Error('Invalid workspace presentation data');
      return value;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return emptyUi(Math.max(startupRevision, revisionFloor.get(filename) ?? 0)); }
  }
  async read(user: string, agent: string): Promise<SavedUi> { return this.load(this.file(user, agent)); }
  private async serialize<T>(filename: string, operation: () => Promise<T>): Promise<T> {
    const previous = queues.get(filename) ?? Promise.resolve(), current = previous.catch(() => undefined).then(operation);
    queues.set(filename, current);
    try { return await current; } finally { if (queues.get(filename) === current) queues.delete(filename); }
  }
  private async save(filename: string, value: SavedUi, changed: boolean): Promise<boolean> {
    // Empty files may disappear, but live browsers must still see a newer revision.
    revisionFloor.set(filename, Math.max(revisionFloor.get(filename) ?? 0, value.state.revision));
    if (!hasPresentationData(value)) { await fs.rm(filename, { force: true }); return true; }
    if (!changed) return false;
    await fs.mkdir(this.root, { recursive: true });
    const temporary = filename + '.' + randomUUID() + '.tmp';
    try { await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600 }); await fs.rename(temporary, filename); }
    finally { await fs.rm(temporary, { force: true }); }
    return false;
  }
  async change(user: string, agent: string, mutate: (value: SavedUi) => void, keep: KeepSession = () => true): Promise<SavedUi> {
    const filename = this.file(user, agent);
    return this.serialize(filename, async () => {
      const value = await this.load(filename), before = JSON.stringify(value);
      mutate(value); prune(value, keep);
      const changed = before !== JSON.stringify(value);
      if (changed) value.state.revision = Math.max(value.state.revision + 1, Date.now());
      await this.save(filename, value, changed);
      return value;
    });
  }
  /** Prunes all scopes, including scopes of agents no longer registered. */
  async sweep(keep: KeepSession, targetIds?: ReadonlySet<string>) {
    let names: string[];
    try { names = await fs.readdir(this.root); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; names = []; }
    const filenames = new Set(names.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => path.join(this.root, name)));
    // Include a first write that has not created its file yet.
    for (const filename of queues.keys()) if (path.dirname(filename) === this.root) filenames.add(filename);
    const result = { removedEntries: 0, deletedFiles: 0, errors: [] as string[] };
    for (const filename of filenames) {
      try {
        await this.serialize(filename, async () => {
          if (targetIds) {
            let contents: string;
            try { contents = await fs.readFile(filename, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
            if (![...targetIds].some(id => contents.includes(JSON.stringify(id)))) return;
          }
          const value = await this.load(filename), removed = prune(value, keep);
          if (removed) value.state.revision = Math.max(value.state.revision + 1, Date.now());
          result.removedEntries += removed;
          if (await this.save(filename, value, removed > 0)) result.deletedFiles++;
        });
      } catch { result.errors.push(path.basename(filename)); }
    }
    return result;
  }
}
export const workspaceUiStore = new WorkspaceUiStore();
export function buildWorkspaceUiRouter(sessions: SessionStore, store = workspaceUiStore) {
  const router = Router();
  router.get('/', async (req, res) => {
    try { res.json(await store.change(getUserId(req), String(req.query.agentId ?? ''), () => {}, id => retainWorkspaceSession(sessions, id))); }
    catch { res.status(503).json({ error: 'Workspace presentation data unavailable' }); }
  });
  router.post('/', async (req, res) => {
    const user = getUserId(req), agent = String(req.query.agentId ?? '');
    const ownedNow = () => new Map(sessions.listByUser(user).filter(record => retainWorkspaceSession(sessions, workspaceSessionId(record.agentId, record.sessionId))).map(record => [workspaceSessionId(record.agentId, record.sessionId), record]));
    const owned = ownedNow();
    const keep = (id: string) => ownedNow().has(id);
    const check = (ids: string[]) => { if (ids.some(id => !keep(id))) throw Error('Session was deleted'); };
    const name = req.body?.name;
    const preview = req.body?.preview;
    if (preview) {
      if (!owned.has(preview.id) || typeof preview.value !== 'string' || preview.value.length > 240) return res.status(400).json({ error: 'Invalid session preview' });
      try { return res.json(await store.change(user, agent, value => { check([preview.id]); value.previews ??= {}; value.previews[preview.id] = preview.value; }, keep)); }
      catch { return res.status(503).json({ error: 'Session preview could not be saved' }); }
    }
    if (name) {
      const record = owned.get(name.id);
      if (!record || record.agentId !== agent || record.mode !== 'direct') return res.status(403).json({ error: 'Session is unavailable or read-only' });
      if (typeof name.value !== 'string' || name.value.length > 200 || /[\u0000-\u001f]/.test(name.value)) return res.status(400).json({ error: 'Invalid name' });
      try { return res.json(await store.change(user, agent, value => { check([name.id]); value.names[name.id] = name.value.trim(); }, keep)); }
      catch { return res.status(503).json({ error: 'Workspace name could not be saved' }); }
    }
    const parsed = parseSessionUiStateRequest(req.body);
    if (!parsed.ok) return res.status(400).json({ error: 'Invalid workspace presentation request', reason: 'invalid-request' });
    const request = parsed.request;
    const ids = 'ids' in request ? request.ids : 'entries' in request ? request.entries.map(entry => entry.id) : [];
    if (ids.some(id => !owned.has(id))) return res.status(403).json({ error: 'Session unavailable', reason: 'request-denied' });
    try { res.json(await store.change(user, agent, value => { check(ids); value.state = applySessionUiStateRequest(value.state, request, Date.now()).state; }, keep)); }
    catch { res.status(503).json({ error: 'Workspace presentation data could not be saved', reason: 'internal' }); }
  });
  return router;
}
