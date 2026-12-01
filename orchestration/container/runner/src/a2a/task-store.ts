import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Role, TaskState } from '@a2a-js/sdk';
import type { ListTasksRequest, ListTasksResponse, Message, Task } from '@a2a-js/sdk';
import type { ServerCallContext, TaskStore } from '@a2a-js/sdk/server';
import { SESSIONS_DIR } from '../config.js';
import { mutateA2AStorage } from './storage-mutations.js';

interface StoredTask {
  savedAt: number;
  task: Task;
  managedOwner?: string;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function ownerScope(context: Pick<ServerCallContext, 'tenant' | 'user'>): string {
  const tenant = context.tenant ?? '';
  const user = context.user?.isAuthenticated ? context.user.userName : 'unauthenticated';
  if ((context.user as { grant?: unknown } | undefined)?.grant) return digest(`managed\0${tenant}\0${user}`);
  return digest(`${tenant}\0${user}`);
}

function recoverableTask(task: Task): Task {
  const message: Message = {
    messageId: randomUUID(),
    contextId: task.contextId,
    taskId: task.id,
    role: Role.ROLE_AGENT,
    parts: [{
      content: {
        $case: 'text',
        value: 'A2A_RUNNER_RESTARTED: the task stream was interrupted by a Runner restart; check the delegated Run before retrying.',
      },
      metadata: {},
      filename: '',
      mediaType: 'text/plain',
    }],
    metadata: {},
    extensions: [],
    referenceTaskIds: [],
  };
  return {
    ...task,
    status: {
      state: TaskState.TASK_STATE_FAILED,
      timestamp: new Date().toISOString(),
      message,
    },
    metadata: {
      ...task.metadata,
      'urn:iotbot:task-recovery:v1': { outcomeUnknown: true },
    },
  };
}

function decodeTask(raw: string): StoredTask {
  return JSON.parse(raw, (_key, value: unknown) => {
    if (
      value !== null
      && typeof value === 'object'
      && 'type' in value
      && value.type === 'Buffer'
      && 'data' in value
      && Array.isArray(value.data)
    ) {
      return Buffer.from(value.data as number[]);
    }
    return value;
  }) as StoredTask;
}

export class PersistentTaskStore implements TaskStore {
  get contextsRoot(): string { return path.join(path.dirname(this.root), 'contexts'); }
  readonly ready: Promise<void>;
  private readonly pendingWrites = new Map<string, Promise<void>>();
  private readonly filesByContext = new Map<string, Set<string>>();
  private readonly managedOwners = new Map<string, string>();

  constructor(private readonly root = path.join(SESSIONS_DIR, 'a2a', 'tasks')) {
    this.root = path.resolve(root);
    this.ready = this.initialize();
  }

  async save(task: Task, context: ServerCallContext): Promise<void> {
    await this.ready;
    const managedOwner = (context.user as { grant?: unknown } | undefined)?.grant ? context.user?.userName : undefined;
    await this.write(task, this.directory(context), managedOwner);
  }

  async load(taskId: string, context: ServerCallContext): Promise<Task | undefined> {
    await this.ready;
    try {
      const saved = decodeTask(await fs.readFile(this.filename(taskId, context), 'utf8'));
      return saved.task.id === taskId ? saved.task : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async list(params: ListTasksRequest, context: ServerCallContext): Promise<ListTasksResponse> {
    await this.ready;
    const directory = this.directory(context);
    let files: string[];
    try {
      files = await fs.readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') files = [];
      else throw error;
    }

    const after = params.statusTimestampAfter ? Date.parse(params.statusTimestampAfter) : undefined;
    if (after !== undefined && !Number.isFinite(after)) throw new Error('Invalid A2A task status timestamp filter');
    const tasks: StoredTask[] = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const stored = decodeTask(await fs.readFile(path.join(directory, file), 'utf8'));
      if (params.contextId && stored.task.contextId !== params.contextId) continue;
      if (
        params.status !== TaskState.TASK_STATE_UNSPECIFIED
        && stored.task.status?.state !== params.status
      ) continue;
      if (after !== undefined && Date.parse(stored.task.status?.timestamp ?? '') < after) continue;
      tasks.push(stored);
    }
    tasks.sort((a, b) => b.savedAt - a.savedAt || a.task.id.localeCompare(b.task.id));

    const pageSize = Math.max(1, Math.min(100, params.pageSize ?? 50));
    const offset = this.decodePageToken(params.pageToken);
    const page = tasks.slice(offset, offset + pageSize).map(({ task }) => ({
      ...task,
      history: params.historyLength === undefined
        ? task.history
        : task.history.slice(-Math.max(0, params.historyLength)),
      artifacts: params.includeArtifacts === true ? task.artifacts : [],
    }));
    const nextOffset = offset + page.length;
    return {
      tasks: page,
      nextPageToken: nextOffset < tasks.length ? Buffer.from(String(nextOffset)).toString('base64url') : '',
      pageSize,
      totalSize: tasks.length,
    };
  }

  async flush(): Promise<void> {
    await this.ready;
    while (this.pendingWrites.size) {
      await Promise.all(this.pendingWrites.values());
    }
  }

  async deleteContext(contextId: string, managedOwner?: string): Promise<void> {
    await this.flush();
    await this.mutate(async () => {
      const files = this.filesByContext.get(contextId), directories = new Set<string>();
      for (const filename of [...files ?? []]) {
        if (managedOwner !== undefined && this.managedOwners.get(filename) !== managedOwner) continue;
        await fs.rm(filename, { force: true });
        files!.delete(filename);
        this.managedOwners.delete(filename);
        directories.add(path.dirname(filename));
      }
      if (files && !files.size) this.filesByContext.delete(contextId);
      await this.pruneEmptyDirectories(directories.size ? directories : undefined);
    });
  }

  /** Platform delegated Tasks use the service caller namespace, not managed direct grants. */
  async deleteOwnerContext(contextId: string, userName: string): Promise<void> {
    await this.flush();
    const directory = this.directory({ tenant: '', user: { isAuthenticated: true, userName } });
    await this.mutate(async () => {
      const files = this.filesByContext.get(contextId);
      for (const filename of [...files ?? []]) {
        if (path.dirname(filename) !== directory) continue;
        await fs.rm(filename, { force: true });
        files!.delete(filename);
        this.managedOwners.delete(filename);
      }
      if (files && !files.size) this.filesByContext.delete(contextId);
      await this.pruneEmptyDirectories([directory]);
    });
  }

  /** Writes and directory removal must not interleave between mkdir and writeFile. */
  private async mutate<T>(operation: () => Promise<T>): Promise<T> {
    return mutateA2AStorage(path.dirname(this.root), operation);
  }

  private async pruneEmptyDirectories(directories?: Iterable<string>): Promise<void> {
    const removeEmpty = async (directory: string) => {
      try { await fs.rmdir(directory); }
      catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    };
    if (!directories) {
      try { directories = (await fs.readdir(this.root, { withFileTypes: true })).filter(entry => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name)).map(entry => path.join(this.root, entry.name)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; directories = []; }
    }
    for (const directory of new Set(directories)) {
      const relative = path.relative(this.root, directory);
      if (!/^[a-f0-9]{64}$/.test(relative)) throw new Error('Task cleanup must stay within its caller scope');
      await removeEmpty(directory);
    }
    await removeEmpty(this.root);
    // a2a is shared with the context journal. rmdir keeps it whenever anything remains.
    const parent = path.dirname(this.root);
    if (path.basename(this.root) === 'tasks' && path.basename(parent) === 'a2a') await removeEmpty(parent);
  }

  private async initialize(): Promise<void> {
    let entries: import('node:fs').Dirent[];
    try { entries = await fs.readdir(this.root, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await this.mutate(() => this.pruneEmptyDirectories([])); return; }
    const directories: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const directory = path.join(this.root, entry.name);
      if (/^[a-f0-9]{64}$/.test(entry.name)) directories.push(directory);
      for (const file of await fs.readdir(directory)) {
        if (!file.endsWith('.json')) continue;
        const filename = path.join(directory, file);
        const stored = decodeTask(await fs.readFile(filename, 'utf8'));
        this.indexTask(stored.task, filename);
        if (stored.managedOwner) this.managedOwners.set(filename, stored.managedOwner);
        const state = stored.task.status?.state;
        if (state !== TaskState.TASK_STATE_SUBMITTED && state !== TaskState.TASK_STATE_WORKING) continue;
        await this.write(recoverableTask(stored.task), directory, stored.managedOwner);
      }
    }
    await this.mutate(() => this.pruneEmptyDirectories(directories));
  }

  private async write(task: Task, directory: string, managedOwner?: string): Promise<void> {
    const filename = path.join(directory, `${digest(task.id)}.json`);
    const previous = this.pendingWrites.get(filename) ?? Promise.resolve();
    const write = previous.catch(() => undefined).then(() => this.mutate(async () => {
      await fs.mkdir(directory, { recursive: true });
      const temporary = `${filename}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, JSON.stringify({ savedAt: Date.now(), task, managedOwner }), 'utf8');
        try {
          await fs.rename(temporary, filename);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EEXIST'].includes(code ?? '')) throw error;
          await fs.rm(filename, { force: true });
          await fs.rename(temporary, filename);
        }
        this.indexTask(task, filename);
        if (managedOwner) this.managedOwners.set(filename, managedOwner);
      } finally {
        await fs.rm(temporary, { force: true });
      }
    }));
    this.pendingWrites.set(filename, write);
    try {
      await write;
    } finally {
      if (this.pendingWrites.get(filename) === write) this.pendingWrites.delete(filename);
    }
  }

  private indexTask(task: Task, filename: string): void {
    const files = this.filesByContext.get(task.contextId) ?? new Set<string>();
    files.add(filename);
    this.filesByContext.set(task.contextId, files);
  }

  private directory(context: Pick<ServerCallContext, 'tenant' | 'user'>): string {
    return path.join(this.root, ownerScope(context));
  }

  private filename(taskId: string, context: ServerCallContext): string {
    return path.join(this.directory(context), `${digest(taskId)}.json`);
  }

  private decodePageToken(token: string): number {
    if (!token) return 0;
    const decoded = Buffer.from(token, 'base64url').toString('utf8');
    if (!/^(0|[1-9]\d*)$/.test(decoded)) throw new Error('Invalid A2A task page token');
    const offset = Number(decoded);
    if (!Number.isSafeInteger(offset)) throw new Error('Invalid A2A task page token');
    return offset;
  }
}
