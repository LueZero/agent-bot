import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import { AgentCard as A2AAgentCard, Role, TaskState } from '@a2a-js/sdk';
import type { AgentCard, AgentSkill, Artifact, Message, Task } from '@a2a-js/sdk';
import {
  AgentEvent,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext,
  type TaskStore,
  type User,
} from '@a2a-js/sdk/server';
import { restHandler } from '@a2a-js/sdk/server/express';
import type { UserBuilder } from '@a2a-js/sdk/server/express';
import { Router } from 'express';
import { AGENT_ID, A2A_SHARED_SECRET, PORT, FILE_ROOT, STORAGE_DOMAIN_ID } from '../config.js';
import { SHARED_FILES_EXTENSION, verifyStorageGrant, resolveFileReferences, type StorageBinding } from '../shared-storage.js';
import { resolveInputAttachments } from '../input-attachments.js';
import type { AgentConfig } from '../agent-config.js';
import { agentLog } from '../logger.js';
import {
  SESSION_EXTENSION, SessionJournal, SessionError, verifyGrant, grantOwner, grantIdentity, digest,
  type SessionGrant, type ManagedContext, type Scope,
} from './sessions.js';
import { SessionRequestHandler, sessionEnvelope, inputFingerprint } from './session-handler.js';
import {
  STANDARD_MODES, collectLinkedFile, negotiateStandardModes, persistableFileParts, readLinkedParts, receiveStandardMessage, validateWireFiles,
} from './standard-files.js';
import { SendMessageRequest } from '@a2a-js/sdk';
export { SESSION_EXTENSION, managedOwnerId } from './sessions.js';

const runnerVersion = (createRequire(import.meta.url)('../../package.json') as { version: string }).version;

export const DELEGATION_EXTENSION = 'urn:iotbot:delegation:v1';
export const DELEGATION_EVENTS_EXTENSION = 'urn:iotbot:delegation-events:v1';

interface DelegationEnvelope {
  fromAgentId: string;
  fromSessionId: string;
  toAgentId: string;
  prompt: string;
  resolvedAttachments?: Array<{
    fileId: string;
    containerPath: string;
    originalName: string;
    mimeType: string;
  }>;
  timeoutMs?: number;
  deadlineAt?: number;
  parentRunId?: string;
  childSessionId?: string;
  runId?: string;
  traceId?: string;
  parentAgentId?: string;
  forwardedUserId?: string;
  forwardedUserAccount?: string;
  executionPolicy?: unknown;
  depth: number;
}

interface DelegationPrincipal extends User {
  readonly userId?: string;
  readonly grant?: SessionGrant;
}

const now = () => new Date().toISOString();

interface WorkspaceFile {
  relativePath: string;
  size: number;
  modifiedAt: number;
}

async function readWorkspaceFiles(
  baseUrl: string,
  sessionId: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<WorkspaceFile[] | undefined> {
  try {
    const response = await fetch(
      `${baseUrl.replace(/\/+$/, '')}/sessions/${encodeURIComponent(sessionId)}/workspace`,
      { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) },
    );
    if (!response.ok) throw new Error(`Workspace listing returned HTTP ${response.status}`);
    const files: unknown = await response.json();
    if (!Array.isArray(files)) throw new Error('Workspace listing returned an invalid response');
    return files.flatMap((file: unknown) => {
      if (!file || typeof file !== 'object') return [];
      const entry = file as Record<string, unknown>;
      if (
        typeof entry.relativePath !== 'string'
        || !entry.relativePath
        || entry.relativePath.startsWith('/')
        || entry.relativePath.split(/[\\/]/).some(part => !part || part === '.' || part === '..')
        || typeof entry.size !== 'number'
        || typeof entry.modifiedAt !== 'number'
      ) return [];
      return [{
        relativePath: entry.relativePath.replace(/\\/g, '/'),
        size: entry.size,
        modifiedAt: entry.modifiedAt,
      }];
    });
  } catch (error) {
    if (signal.aborted) throw error;
    agentLog('WARN', sessionId, `a2a:workspace_listing_unavailable ${String(error)}`);
    return undefined;
  }
}

function undeliveredWorkspaceFiles(
  before: WorkspaceFile[] | undefined,
  after: WorkspaceFile[] | undefined,
  reported: Set<string>,
): string[] | undefined {
  if (!before || !after) return undefined;
  const previous = new Map(before.map(file => [file.relativePath, `${file.size}:${file.modifiedAt}`]));
  return after
    .filter(file => {
      const oldValue = previous.get(file.relativePath);
      return (oldValue === undefined || oldValue !== `${file.size}:${file.modifiedAt}`)
        && !reported.has(file.relativePath)
        && !file.relativePath.split('/').some(part => part.startsWith('.'));
    })
    .map(file => file.relativePath)
    .sort()
    .slice(0, 20);
}

function agentMessage(taskId: string, contextId: string, text: string): Message {
  return {
    messageId: randomUUID(),
    contextId,
    taskId,
    role: Role.ROLE_AGENT,
    parts: [{ content: { $case: 'text', value: text }, metadata: {}, filename: '', mediaType: 'text/plain' }],
    metadata: {},
    extensions: [],
    referenceTaskIds: [],
  };
}

function publishStatus(
  bus: ExecutionEventBus,
  taskStore: TaskStoreWithFlush,
  taskId: string,
  contextId: string,
  state: TaskState,
  text?: string,
  metadata?: Record<string, unknown>,
): Promise<void> {
  bus.publish(AgentEvent.statusUpdate({
    taskId,
    contextId,
    status: {
      state,
      message: text === undefined ? undefined : agentMessage(taskId, contextId, text),
      timestamp: now(),
    },
    metadata,
  }));
  return settleTaskEvents(taskStore, state !== TaskState.TASK_STATE_WORKING);
}

type TaskStoreWithFlush = TaskStore & {
  contextsRoot?: string;
  flush?: () => Promise<void>;
  deleteContext?: (contextId: string, managedOwner?: string) => Promise<void>;
  deleteOwnerContext?: (contextId: string, userName: string) => Promise<void>;
};

async function settleTaskEvents(taskStore: TaskStoreWithFlush, flush = false): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
  if (flush) await taskStore.flush?.();
}

type AgentCardMetadata = Pick<AgentConfig, 'name' | 'description' | 'a2a'>;

function card(
  baseUrl = `http://127.0.0.1:${PORT}`,
  agentId = AGENT_ID,
  metadata: AgentCardMetadata = {},
): AgentCard {
  const modes = STANDARD_MODES;
  const skillModes = (declared?: string[]): string[] => {
    if (!declared?.length) return modes;
    if (declared.some(mode => !modes.includes(mode))) throw new Error('A2A_CARD_UNSUPPORTED: unsupported skill MIME');
    return declared;
  };
  const name = metadata.name?.trim() || agentId;
  const description = metadata.description?.trim() || `A2A endpoint for ${agentId}.`;
  const skills: AgentSkill[] = metadata.a2a?.skills
    ? metadata.a2a.skills.map(skill => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      tags: skill.tags ?? [],
      examples: skill.examples ?? [],
      inputModes: skillModes(skill.inputModes),
      outputModes: skillModes(skill.outputModes),
      securityRequirements: [{ schemes: { runnerService: { list: [] } } }],
    }))
    : [{
      id: 'delegated-task',
      name,
      description,
      tags: ['delegation'],
      examples: [],
      inputModes: modes,
      outputModes: modes,
      securityRequirements: [{ schemes: { runnerService: { list: [] } } }],
    }];
  return {
    name,
    description,
    supportedInterfaces: [{
      url: `${baseUrl.replace(/\/+$/, '')}/a2a/protocol`,
      protocolBinding: 'HTTP+JSON',
      protocolVersion: '1.0',
      tenant: '',
    }],
    provider: metadata.a2a?.provider,
    version: metadata.a2a?.version ?? runnerVersion,
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extensions: [{
        uri: SHARED_FILES_EXTENSION,
        description: 'Authorized references to files in the same shared storage domain.',
        required: false,
        params: { storageDomainId: STORAGE_DOMAIN_ID },
      }, {
        uri: DELEGATION_EXTENSION,
        description: 'Carries a validated one-level Agent Bot delegation request.',
        required: false,
        params: { agentId },
      }, {
        uri: SESSION_EXTENSION,
        description: 'Durable Agent Bot context lifecycle, scoped grants, and idempotent operations.',
        required: false,
        params: { profile: 'agent-bot-session-v1', delegatedDeletion: true, observationVersion: 1, baseUrl: `${baseUrl.replace(/\/+$/, '')}/a2a/session/v1`, agentId },
      }, {
        uri: DELEGATION_EVENTS_EXTENSION,
        description: 'Carries Agent Bot progress events in Task status metadata.',
        required: false,
        params: undefined,
      }],
      extendedAgentCard: false,
    },
    defaultInputModes: skills.length ? [...new Set(skills.flatMap(skill => skill.inputModes))] : modes,
    defaultOutputModes: skills.length ? [...new Set(skills.flatMap(skill => skill.outputModes))] : modes,
    skills,
    securitySchemes: {
      runnerService: {
        scheme: {
          $case: 'apiKeySecurityScheme',
          value: {
            description: 'Internal Orchestrator-to-Runner service credential.',
            location: 'header',
            name: 'X-A2A-Secret',
          },
        },
      },
    },
    securityRequirements: [{ schemes: { runnerService: { list: [] } } }],
    signatures: [],
  };
}

function standardSessionId(context: RequestContext, userId: string): string {
  const identity = `${context.context.tenant ?? ''}\0${userId}\0${context.contextId}`;
  return `a2a-${createHash('sha256').update(identity).digest('base64url')}`;
}

function standardOwnerId(context: RequestContext, userId: string): string {
  const tenant = context.context.tenant;
  if (!tenant) return userId;
  return `a2a-${createHash('sha256').update(`${tenant}\0${userId}`).digest('base64url')}`;
}

function standardRunId(taskId: string): string {
  return `a2a-${createHash('sha256').update(taskId).digest('base64url')}`;
}

function managedTextPrompt(message: Message): string {
  const parts = message.parts.map(part => {
    if (part.content?.$case !== 'text' || (part.mediaType && part.mediaType !== 'text/plain')) {
      throw new Error('A2A_INPUT_UNSUPPORTED: this Agent accepts text message parts only');
    }
    return part.content.value;
  });
  const prompt = parts.join('\n').trim();
  if (!prompt) throw new Error('A2A_INPUT_INVALID: message must contain non-empty text');
  return prompt;
}

function delegatedPrompt(taskPrompt: string): string {
  return `[New delegated task — supersedes any earlier unfinished or interrupted task in this session; do not resume earlier work unless asked below]\n\n` +
    `${taskPrompt}\n\n[Delegation handoff protocol]\n` +
    `This transport protocol is not part of the task. When work ends, call delegate_status exactly once; a valid report immediately terminates this delegated run:\n` +
    `- success: delegated work is fully complete.\n` +
    `- needs_confirmation: work, a blocker, or a decision remains; explain it in remaining.\n` +
    `Write deliverables into the current user's shared file root. List completed relative paths in delegate_status.artifacts so the caller receives their handoff references; other files remain available in that same user's file management.\n` +
    `Do not report status only in ordinary response text, and do not emit more output or call another tool after delegate_status.`;
}

async function* readSse(response: Response): AsyncGenerator<Record<string, unknown>> {
  if (!response.body) throw new Error('Runner prompt returned no event stream');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let terminal = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        if (!terminal) throw new Error('STREAM_INCOMPLETE: Runner prompt ended without a terminal event');
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame.split(/\r?\n/).find(line => line.startsWith('data:'))?.slice(5).trim();
        if (data) {
          const parsed: unknown = JSON.parse(data);
          if (parsed && typeof parsed === 'object') {
            const event = parsed as Record<string, unknown>;
            if (event.type === 'done' || event.type === 'error') terminal = true;
            yield event;
          }
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function* readManagedEventBatches(response: Response): AsyncGenerator<Record<string, unknown>[]> {
  const source = readSse(response);
  const isDelta = (event: Record<string, unknown>) => event.type === 'thinking_delta' || event.type === 'text_delta';
  let pending: ReturnType<typeof source.next> | undefined;
  try {
    while (true) {
      const first = await (pending ?? source.next());
      if (first.done) return;
      pending = undefined;
      const batch = [first.value];
      if (isDelta(first.value)) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const elapsed = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 80); });
        try {
          while (batch.length < 64) {
            pending = source.next();
            // If the read fails, retain the prefix; awaiting it after this batch surfaces the error.
            const item = await Promise.race([pending.catch(() => undefined), elapsed]);
            if (!item || item.done) break;
            pending = undefined;
            batch.push(item.value);
            if (!isDelta(item.value)) break;
          }
        } finally { clearTimeout(timer); }
      }
      yield batch;
    }
  } finally { await source.return(undefined); }
}

class RunnerDelegationExecutor implements AgentExecutor {
  private readonly running = new Map<string, {
    contextId: string;
    managedOwner?: string;
    legacyOwner?: string;
    controller: AbortController;
    done: Promise<void>;
    finish: () => void;
  }>();

  constructor(
    private readonly baseUrl: string,
    private readonly agentId: string,
    private readonly taskStore: TaskStoreWithFlush,
    private readonly journal: SessionJournal,
    private readonly agentCard: AgentCard,
  ) {}

  async execute(context: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const controller = new AbortController();
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const principal = context.context.user as DelegationPrincipal | undefined;
    const running = {
      contextId: context.contextId, controller, done, finish,
      managedOwner: principal?.grant ? grantIdentity(principal.grant) : undefined,
      legacyOwner: principal?.grant ? undefined : principal?.userName,
    };
    this.running.set(context.taskId, running);
    try {
      await this.executeTask(context, bus, controller);
    } finally {
      if (this.running.get(context.taskId) === running) this.running.delete(context.taskId);
      finish();
    }
  }

  private async executeTask(
    context: RequestContext,
    bus: ExecutionEventBus,
    controller: AbortController,
  ): Promise<void> {
    const { taskId, contextId, userMessage } = context;
    const task: Task = {
      id: taskId,
      contextId,
      status: { state: TaskState.TASK_STATE_SUBMITTED, timestamp: now(), message: undefined },
      artifacts: [],
      history: [userMessage],
      metadata: {},
    };
    bus.publish(AgentEvent.task(task));
    await settleTaskEvents(this.taskStore, true);

    const principal = context.context.user as DelegationPrincipal | undefined;
    const userId = principal?.userId ?? (
      principal?.userName && principal.userName !== 'orchestrator' ? principal.userName : undefined
    );
    if (!principal?.isAuthenticated) {
      await publishStatus(bus, this.taskStore, taskId, contextId, TaskState.TASK_STATE_FAILED, 'A2A caller is not authenticated');
      return;
    }
    if (principal.grant) {
      await this.executeManagedTask(context, bus, controller, principal.grant);
      return;
    }

    const envelope = userMessage.metadata?.[DELEGATION_EXTENSION] as DelegationEnvelope | undefined;
    if (!Object.prototype.hasOwnProperty.call(userMessage.metadata ?? {}, DELEGATION_EXTENSION)) {
      await this.executeStandardTask(context, bus, controller, userId);
      return;
    }
    if (
      !envelope
      || envelope.depth !== 1
      || envelope.toAgentId !== this.agentId
      || envelope.childSessionId !== contextId
      || !envelope.fromAgentId
      || !envelope.fromSessionId
      || !envelope.prompt
      || !userId
    ) {
      await publishStatus(
        bus, this.taskStore, taskId, contextId, TaskState.TASK_STATE_FAILED,
        'DELEGATION_INVALID: request must be a one-level task addressed to this Runner with an authenticated user',
      );
      return;
    }

    await publishStatus(bus, this.taskStore, taskId, contextId, TaskState.TASK_STATE_WORKING);
    const headers = {
      'Content-Type': 'application/json',
      'X-A2A-Secret': A2A_SHARED_SECRET,
      'X-Forwarded-User': userId,
    };
    let sawError: string | undefined;
    let needsConfirmation = false;
    let resultText = '';
    let eventSequence = 0;
    const reportedArtifacts = new Set<string>();
    let phase = 'session-create';

    try {
      const fileMetadata = userMessage.metadata?.[SHARED_FILES_EXTENSION] as { storageGrant?: unknown; inputs?: unknown } | undefined;
      const storageBinding = fileMetadata
        ? verifyStorageGrant(fileMetadata.storageGrant, contextId, this.agentId, STORAGE_DOMAIN_ID, A2A_SHARED_SECRET)
        : undefined;
      const attachments = fileMetadata ? await resolveInputAttachments(storageBinding, fileMetadata.inputs ?? []) : [];
      if (envelope.resolvedAttachments?.length && !fileMetadata) throw new Error('STORAGE_BINDING_REQUIRED: raw attachment paths are not accepted');
      const create = await fetch(`${this.baseUrl}/sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sessionId: contextId,
          userId,
          mode: 'delegated',
          storageBinding,
          parentSessionId: envelope.fromSessionId,
          parentAgentId: envelope.parentAgentId ?? envelope.fromAgentId,
        }),
        signal: controller.signal,
      });
      if (!create.ok) throw new Error(`SESSION_CREATE_FAILED: HTTP ${create.status} ${await create.text()}`);
      await create.text();

      const workspaceBefore = fileMetadata ? undefined : await readWorkspaceFiles(this.baseUrl, contextId, headers, controller.signal);
      phase = 'prompt-stream';
      const prompt = await fetch(`${this.baseUrl}/sessions/${encodeURIComponent(contextId)}/prompt/stream`, {
        method: 'POST',
        headers: {
          ...headers,
          ...(envelope.deadlineAt ? { 'X-Delegation-Deadline': String(envelope.deadlineAt) } : {}),
        },
        body: JSON.stringify({
          message: delegatedPrompt(envelope.prompt),
          attachments,
          runId: envelope.runId ?? taskId,
          traceId: envelope.traceId,
          parentRunId: envelope.parentRunId,
          deadlineAt: envelope.deadlineAt,
          executionPolicy: envelope.executionPolicy,
          verifiedAccount: envelope.forwardedUserAccount,
        }),
        signal: controller.signal,
      });
      if (!prompt.ok) throw new Error(`TARGET_ERROR: HTTP ${prompt.status} ${await prompt.text()}`);

      for await (const event of readSse(prompt)) {
        if (event.type === 'text_delta' && typeof event.delta === 'string') resultText += event.delta;
        if (event.type === 'error') sawError = `${String(event.code ?? 'TARGET_ERROR')}: ${String(event.message ?? 'Delegated run failed')}`;
        if (event.type === 'tool_end' && event.toolName === 'delegate_status' && event.isError !== true) {
          const report = (event.details as { delegateStatus?: { status?: unknown; artifacts?: unknown } } | undefined)?.delegateStatus;
          needsConfirmation = report?.status === 'needs_confirmation';
          if (Array.isArray(report?.artifacts)) {
            for (const file of report.artifacts) {
              if (typeof file === 'string') reportedArtifacts.add(file.replace(/\\/g, '/'));
            }
          }
        }
        await publishStatus(bus, this.taskStore, taskId, contextId, TaskState.TASK_STATE_WORKING, undefined, {
          [DELEGATION_EVENTS_EXTENSION]: [{ ...event, eventSequence: eventSequence++ }],
        });
      }

      const state = controller.signal.aborted
        ? TaskState.TASK_STATE_CANCELED
        : sawError
          ? TaskState.TASK_STATE_FAILED
          : needsConfirmation
            ? TaskState.TASK_STATE_INPUT_REQUIRED
            : TaskState.TASK_STATE_COMPLETED;
      const outputs = fileMetadata && (state === TaskState.TASK_STATE_COMPLETED || state === TaskState.TASK_STATE_INPUT_REQUIRED)
        ? (await resolveFileReferences(FILE_ROOT, STORAGE_DOMAIN_ID, storageBinding,
          [...reportedArtifacts].map(relativePath => ({ storageDomainId: STORAGE_DOMAIN_ID, relativePath }))).catch(error => { throw new Error(`ARTIFACT_FAILED: ${String(error)}`); })).map(file => file.fileRef)
        : [];
      if (state === TaskState.TASK_STATE_COMPLETED || state === TaskState.TASK_STATE_INPUT_REQUIRED) {
        const workspaceAfter = fileMetadata ? undefined : await readWorkspaceFiles(this.baseUrl, contextId, headers, controller.signal);
        const undeliveredFiles = undeliveredWorkspaceFiles(workspaceBefore, workspaceAfter, reportedArtifacts);
        await publishStatus(bus, this.taskStore, taskId, contextId, TaskState.TASK_STATE_WORKING, undefined, {
          [DELEGATION_EVENTS_EXTENSION]: [{
            type: 'delegation_end',
            result: resultText,
              undeliveredFiles,
            eventSequence: eventSequence++,
          }],
        });
      }
      if (resultText && state !== TaskState.TASK_STATE_FAILED && state !== TaskState.TASK_STATE_CANCELED) {
        const artifact: Artifact = {
          artifactId: `${taskId}-result`,
          name: 'delegation-result',
          description: 'Text result returned by the delegated agent.',
          parts: [{
            content: { $case: 'text', value: resultText },
            metadata: {},
            filename: '',
            mediaType: 'text/plain',
          }],
          metadata: { kind: 'delegation-result' },
          extensions: [],
        };
        bus.publish(AgentEvent.artifactUpdate({
          taskId,
          contextId,
          artifact,
          append: false,
          lastChunk: true,
          metadata: {},
        }));
        await settleTaskEvents(this.taskStore, true);
      }
      await publishStatus(bus, this.taskStore, taskId, contextId, state, sawError ?? resultText,
        fileMetadata ? { [SHARED_FILES_EXTENSION]: { outputs } } : undefined);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const cause = error instanceof Error && error.cause instanceof Error ? ` cause=${error.cause.message}` : '';
      const cancelled = controller.signal.aborted;
      await publishStatus(
        bus, this.taskStore,
        taskId,
        contextId,
        cancelled ? TaskState.TASK_STATE_CANCELED : TaskState.TASK_STATE_FAILED,
        cancelled ? 'CANCELLED: delegated run was cancelled' : message,
      );
      agentLog(cancelled ? 'WARN' : 'ERROR', contextId, `a2a:task_failed phase=${phase} ${message}${cause}`);
    }
  }

  private async executeManagedTask(
    context: RequestContext, bus: ExecutionEventBus, controller: AbortController, grant: SessionGrant,
  ): Promise<void> {
    const { taskId, contextId, userMessage } = context;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const envelope = sessionEnvelope(userMessage);
      const managed = await this.journal.transaction(contextId, async existing => {
        const found = this.journal.owned(existing, grant);
        if (found.status !== 'active') throw new SessionError(409, 'SESSION_CONTEXT_NOT_ACTIVE');
        const operation = found.operations[envelope.operationId];
        if (!operation) throw new SessionError(409, 'SESSION_OPERATION_NOT_RESERVED');
        operation.taskId = taskId;
        await this.journal.save(found);
        return found;
      });
      const fileMetadata = userMessage.metadata?.[SHARED_FILES_EXTENSION] as { inputs?: unknown } | undefined;
      const attachments = await resolveInputAttachments(managed.storageBinding, fileMetadata?.inputs ?? []);
      timer = setTimeout(() => controller.abort(new Error('DEADLINE_EXCEEDED')),
        Math.max(0, Math.min(2_147_483_647, envelope.deadlineAt - Date.now())));
      const requestHeaders = context.context.state.get('headers') as Record<string, unknown> | undefined;
      const capability = requestHeaders?.['x-delegation-capability'];
      const headers = {
        'Content-Type': 'application/json', 'X-A2A-Secret': A2A_SHARED_SECRET,
        'X-Forwarded-User': managed.owner,
        ...(typeof capability === 'string' ? { 'X-Delegation-Capability': capability } : {}),
      };
      await publishStatus(bus, this.taskStore, taskId, contextId, TaskState.TASK_STATE_WORKING);
      const action = envelope.kind === 'compaction' ? 'compact' : 'prompt';
      const response = await fetch(`${this.baseUrl}/sessions/${encodeURIComponent(managed.sessionId)}/${action}/stream`, {
        method: 'POST', headers,
        body: JSON.stringify({
          ...(envelope.kind === 'compaction'
            ? { customInstructions: envelope.customInstructions }
            : { message: managedTextPrompt(userMessage), attachments }),
          runId: envelope.operationId, traceId: envelope.operationId,
          deadlineAt: envelope.deadlineAt, executionPolicy: envelope.executionPolicy, verifiedAccount: grant.userAccount,
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail: unknown = response.headers.get('content-type')?.includes('application/json') ? await response.json() : undefined;
        const code = detail && typeof detail === 'object' && 'code' in detail && typeof detail.code === 'string'
          && /^[A-Z][A-Z0-9_]{0,63}$/.test(detail.code) ? detail.code : 'TARGET_ERROR';
        const message = detail && typeof detail === 'object' && 'error' in detail && typeof detail.error === 'string'
          ? detail.error : `Runner returned HTTP ${response.status}`;
        await publishStatus(bus, this.taskStore, taskId, contextId, TaskState.TASK_STATE_FAILED, message, {
          [SESSION_EXTENSION]: { events: [{ type: 'error', code, message, eventSequence: 0 }] },
        });
        return;
      }
      let sequence = 0;
      let failure: string | undefined;
      let result = '';
      for await (const batch of readManagedEventBatches(response)) {
        for (const event of batch) {
          if (event.type === 'text_delta' && typeof event.delta === 'string') result += event.delta;
          if (event.type === 'error') failure = `${String(event.code ?? 'TARGET_ERROR')}: ${String(event.message)}`;
        }
        await publishStatus(bus, this.taskStore, taskId, contextId, TaskState.TASK_STATE_WORKING, undefined, {
          [SESSION_EXTENSION]: { events: batch.map(event => ({ ...event, eventSequence: sequence++ })) },
        });
      }
      if (result) await this.publishTextChunk(bus, taskId, contextId, result, true);
      await publishStatus(bus, this.taskStore, taskId, contextId,
        controller.signal.aborted ? TaskState.TASK_STATE_CANCELED
          : failure ? TaskState.TASK_STATE_FAILED : TaskState.TASK_STATE_COMPLETED, failure ?? result);
    } catch (error) {
      await publishStatus(bus, this.taskStore, taskId, contextId,
        controller.signal.aborted ? TaskState.TASK_STATE_CANCELED : TaskState.TASK_STATE_FAILED, String(error));
    } finally { if (timer) clearTimeout(timer); }
  }

  private async executeStandardTask(
    context: RequestContext,
    bus: ExecutionEventBus,
    controller: AbortController,
    userId: string | undefined,
  ): Promise<void> {
    const { taskId, contextId, userMessage } = context;
    if (!userId) {
      await publishStatus(bus, this.taskStore, taskId, contextId, TaskState.TASK_STATE_FAILED, 'A2A caller has no authenticated identity');
      return;
    }

    const sessionId = standardSessionId(context, userId);
    const sessionOwnerId = standardOwnerId(context, userId);
    const runId = standardRunId(taskId);
    await publishStatus(bus, this.taskStore, taskId, contextId, TaskState.TASK_STATE_WORKING);
    const headers = {
      'Content-Type': 'application/json',
      'X-A2A-Secret': A2A_SHARED_SECRET,
      'X-Forwarded-User': userId,
    };
    let phase = 'standard-input';
    let sawError: string | undefined;
    let pendingText = '';
    let failed = false;
    const linked = new Set<string>();

    try {
      const modes = negotiateStandardModes(userMessage, this.agentCard, context.request.configuration?.acceptedOutputModes);
      const input = await receiveStandardMessage(userMessage, sessionOwnerId, controller.signal);
      phase = 'session-create';
      const create = await fetch(`${this.baseUrl}/sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ sessionId, userId: sessionOwnerId, mode: 'a2a' }),
        signal: controller.signal,
      });
      if (!create.ok) throw new Error(`SESSION_CREATE_FAILED: HTTP ${create.status} ${await create.text()}`);
      await create.text();

      phase = 'prompt-stream';
      const response = await fetch(`${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/prompt/stream`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...input, runId, traceId: runId }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`TARGET_ERROR: HTTP ${response.status} ${await response.text()}`);

      for await (const event of readSse(response)) {
        collectLinkedFile(linked, event);
        if (modes.has('text/plain') && event.type === 'text_delta' && typeof event.delta === 'string' && event.delta) {
          if (pendingText) {
            await this.publishTextChunk(bus, taskId, contextId, pendingText, false);
          }
          pendingText = event.delta;
        }
        if (event.type === 'error') {
          failed = true;
          sawError = `${String(event.code ?? 'TARGET_ERROR')}: ${String(event.message ?? 'A2A task failed')}`;
        }
      }

      phase = 'standard-output';
      const parts = !failed && linked.size ? await readLinkedParts(linked, sessionOwnerId, modes, controller.signal) : [];
      if (pendingText) await this.publishTextChunk(bus, taskId, contextId, pendingText, true);
      else if (!failed && !parts.length) {
        if (!modes.has('text/plain')) throw new Error('A2A_OUTPUT_UNSUPPORTED: no linked file matched the requested output modes');
        await this.publishTextChunk(bus, taskId, contextId, '', true);
      }
      for (const [index, part] of parts.entries()) {
        bus.publish(AgentEvent.artifactUpdate({
          taskId, contextId, append: false, lastChunk: true, metadata: {},
          artifact: {
            artifactId: `${taskId}-file-${index + 1}`, name: part.filename, description: '',
            parts: [part], metadata: {}, extensions: [],
          },
        }));
        await settleTaskEvents(this.taskStore);
      }
      await publishStatus(
        bus,
        this.taskStore,
        taskId,
        contextId,
        controller.signal.aborted
          ? TaskState.TASK_STATE_CANCELED
          : failed
            ? TaskState.TASK_STATE_FAILED
            : TaskState.TASK_STATE_COMPLETED,
        sawError,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const cancelled = controller.signal.aborted;
      await publishStatus(
        bus,
        this.taskStore,
        taskId,
        contextId,
        cancelled ? TaskState.TASK_STATE_CANCELED : TaskState.TASK_STATE_FAILED,
        cancelled ? 'CANCELLED: A2A task was cancelled' : message,
      );
      agentLog(cancelled ? 'WARN' : 'ERROR', contextId, `a2a:task_failed phase=${phase} ${message}`);
    }
  }

  private async publishTextChunk(
    bus: ExecutionEventBus,
    taskId: string,
    contextId: string,
    text: string,
    lastChunk: boolean,
  ): Promise<void> {
    const artifact: Artifact = {
      artifactId: `${taskId}-response`,
      name: 'response',
      description: 'Text response from the Agent.',
      parts: text
        ? [{
            content: { $case: 'text', value: text },
            metadata: {},
            filename: '',
            mediaType: 'text/plain',
          }]
        : [],
      metadata: {},
      extensions: [],
    };
    bus.publish(AgentEvent.artifactUpdate({
      taskId,
      contextId,
      artifact,
      append: true,
      lastChunk,
      metadata: {},
    }));
    await settleTaskEvents(this.taskStore);
  }

  async cancelContext(contextId: string, managedOwner?: string, legacyOwner?: string): Promise<void> {
    const tasks = [...this.running.values()].filter(task => task.contextId === contextId
      && (managedOwner === undefined || task.managedOwner === managedOwner)
      && (legacyOwner === undefined || task.legacyOwner === legacyOwner));
    for (const task of tasks) task.controller.abort(new Error('SESSION_DELETED'));
    await Promise.all(tasks.map(task => task.done));
  }

  async cancelTask(taskId: string, _bus: ExecutionEventBus): Promise<void> {
    const running = this.running.get(taskId);
    if (!running) return;
    this.interruptTask(taskId);
    const managed = await this.journal.load(running.contextId);
    const operation = managed && Object.values(managed.operations).find(item => item.taskId === taskId);
    if (!managed || !operation) return;
    try {
      const response = await fetch(`${this.baseUrl}/sessions/${encodeURIComponent(managed.sessionId)}/abort`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', 'X-A2A-Secret': A2A_SHARED_SECRET,
          'X-Forwarded-User': managed.owner,
        },
        body: JSON.stringify({ runId: operation.runId, reason: 'a2a_cancel' }),
        signal: AbortSignal.timeout(5000),
      });
      const result = await response.json() as { stopped?: boolean };
      if (response.ok && result.stopped === true) {
        await this.journal.transaction(managed.contextId, async () => {
          operation.stopConfirmed = true;
          await this.journal.save(managed);
        });
      }
    } catch { /* Cancellation is retried by context management until confirmed. */ }
  }

  interruptTask(taskId: string): void {
    this.running.get(taskId)?.controller.abort(new Error('CANCELLED'));
  }
}

export function buildRunnerA2ACardJson(baseUrl: string, agentId = AGENT_ID, metadata?: AgentCardMetadata) {
  return A2AAgentCard.toJSON(card(baseUrl, agentId, metadata));
}

export type RunnerA2ARouter = Router & {
  cleanupSession(contextId: string, sessionOwner?: string): Promise<void>;
};

export function buildRunnerA2ARouter(
  taskStore: TaskStoreWithFlush,
  baseUrl = `http://127.0.0.1:${PORT}`,
  agentId = AGENT_ID,
  metadata?: AgentCardMetadata,
): RunnerA2ARouter {
  const journal = new SessionJournal(taskStore.contextsRoot);
  const userBuilder: UserBuilder = async req => {
    const scoped = (req as typeof req & { sessionGrant?: SessionGrant }).sessionGrant;
    if (scoped) return {
      isAuthenticated: true, userName: grantIdentity(scoped), userId: grantOwner(scoped), grant: scoped,
    } as DelegationPrincipal;
    const request = req as typeof req & { body?: { message?: Message } };
    const envelope = request.body?.message?.metadata?.[DELEGATION_EXTENSION] as DelegationEnvelope | undefined;
    const userId = req.get('x-forwarded-user') ?? envelope?.forwardedUserId;
    const provided = req.get('x-a2a-secret');
    const providedBuffer = provided ? Buffer.from(provided) : undefined;
    const expectedBuffer = Buffer.from(A2A_SHARED_SECRET);
    const authenticated = Boolean(
      providedBuffer
      && expectedBuffer.length > 0
      && providedBuffer.length === expectedBuffer.length
      && timingSafeEqual(providedBuffer, expectedBuffer),
    );
    return {
      isAuthenticated: authenticated && Boolean(userId),
      userName: userId ?? 'orchestrator',
    };
  };
  const agentCard = card(baseUrl, agentId, metadata);
  const executor = new RunnerDelegationExecutor(baseUrl, agentId, taskStore, journal, agentCard);
  const handler = new SessionRequestHandler(
    agentCard,
    {
      save: (task, context) => taskStore.save(persistableFileParts(task), context),
      load: (id, context) => taskStore.load(id, context),
      list: (params, context) => taskStore.list(params, context),
    },
    executor,
  );
  handler.journal = journal;
  const router = Router() as RunnerA2ARouter;
  const serviceAuthenticated = (provided: string | undefined) => {
    const actual = Buffer.from(provided ?? '');
    const expected = Buffer.from(A2A_SHARED_SECRET);
    return expected.length > 0 && actual.length === expected.length && timingSafeEqual(actual, expected);
  };
  router.use(async (req, res, next) => {
    try {
      const management = req.path.startsWith('/session/');
      const token = req.get('x-agent-bot-grant');
      const hasEnvelope = Object.prototype.hasOwnProperty.call(req.body?.message?.metadata ?? {}, SESSION_EXTENSION);
      if (!management && !token && !hasEnvelope) {
        if (!Object.hasOwn(req.body?.message?.metadata ?? {}, DELEGATION_EXTENSION)) {
          try { validateWireFiles(req.body?.message?.parts); }
          catch (error) { throw new SessionError(400, error instanceof Error ? error.message : 'A2A_INPUT_INVALID'); }
        }
        const contextId = req.body?.message?.contextId ?? req.query.contextId;
        if (typeof contextId === 'string' && await journal.transaction(contextId, async existing => existing)) {
          throw new SessionError(403, 'SESSION_GRANT_REQUIRED');
        }
        return next();
      }
      if (!serviceAuthenticated(req.get('x-a2a-secret'))) throw new SessionError(401, 'A2A_SERVICE_AUTH_REQUIRED');
      const scope: Scope = management
        ? req.method === 'PUT' ? 'create' : req.method === 'DELETE' ? 'delete'
          : req.path.endsWith('/cancel') ? 'cancel' : req.method === 'GET' ? 'read' : 'send'
        : req.path.endsWith(':cancel') ? 'cancel'
          : req.path.includes('/message:') ? 'send' : 'read';
      const grant = verifyGrant(token, agentId, scope);
      (req as typeof req & { sessionGrant: SessionGrant }).sessionGrant = grant;
      if (!management) {
        if (typeof req.query.contextId === 'string' && req.query.contextId !== grant.contextId) {
          throw new SessionError(403, 'SESSION_CONTEXT_MISMATCH');
        }
        const managed = await journal.transaction(grant.contextId, async existing => journal.owned(existing, grant));
        if (managed.status !== 'active') throw new SessionError(409, 'SESSION_CONTEXT_NOT_ACTIVE');
        if (scope === 'send') {
          const parsed = SendMessageRequest.fromJSON(req.body);
          if (!parsed.message || parsed.message.contextId !== grant.contextId) {
            throw new SessionError(403, 'SESSION_CONTEXT_MISMATCH');
          }
          if (Object.prototype.hasOwnProperty.call(parsed.message.metadata ?? {}, DELEGATION_EXTENSION)) {
            throw new SessionError(400, 'SESSION_ENVELOPE_INVALID');
          }
          if (parsed.message.parts.some(part => part.content?.$case === 'raw' || part.content?.$case === 'url')) {
            throw new SessionError(400, 'A2A_INPUT_UNSUPPORTED: managed tasks use authorized shared file references');
          }
          const envelope = sessionEnvelope(parsed.message);
          const operation = managed.operations[envelope.operationId];
          if (operation && operation.fingerprint !== inputFingerprint(parsed)) {
            throw new SessionError(409, 'SESSION_OPERATION_CONFLICT');
          }
          await handler.prepare(parsed, grant);
        }
      }
      next();
    } catch (error) {
      res.status(error instanceof SessionError ? error.status : 500).json({ error: String(error instanceof Error ? error.message : error) });
    }
  });
  const managementPath = '/session/v1/contexts/:contextId';
  router.all([managementPath, `${managementPath}/*`], async (req, res, next) => {
    const grant = (req as typeof req & { sessionGrant: SessionGrant }).sessionGrant;
    if (grant.contextId !== req.params.contextId) return res.status(403).json({ error: 'SESSION_CONTEXT_MISMATCH' });
    next();
  });
  const localHeaders = (managed: ManagedContext) => ({
    'Content-Type': 'application/json', 'X-A2A-Secret': A2A_SHARED_SECRET,
    'X-Forwarded-User': managed.legacyOwner ?? managed.owner,
  });
  const management = (action: (req: import('express').Request, res: import('express').Response, grant: SessionGrant) => Promise<unknown>) =>
    async (req: import('express').Request, res: import('express').Response) => {
      try { await action(req, res, (req as typeof req & { sessionGrant: SessionGrant }).sessionGrant); }
      catch (error) {
        res.status(error instanceof SessionError ? error.status : 500).json({ error: error instanceof Error ? error.message : String(error) });
      }
    };
  router.put(managementPath, management(async (req, res, grant) => {
    if (req.get('idempotency-key') !== grant.contextId || req.body?.mode !== 'direct') {
      throw new SessionError(400, 'SESSION_CREATE_INVALID');
    }
    const managed = await journal.transaction(grant.contextId, async existing => {
      const found: ManagedContext = existing ? journal.owned(existing, grant) : {
        contextId: grant.contextId, owner: grantOwner(grant),
        ...(grant.storageBinding ? { storageBinding: grant.storageBinding } : {}),
        sessionId: grant.contextId, status: 'creating', operations: {},
      };
      if (found.status === 'deleting' || found.status === 'deleted') throw new SessionError(409, 'SESSION_CONTEXT_DELETED');
      if (found.status === 'active') return found;
      await journal.save(found);
      const response = await fetch(`${baseUrl}/sessions`, {
        method: 'POST', headers: localHeaders(found),
        body: JSON.stringify({ sessionId: found.sessionId, userId: found.owner, mode: 'direct', storageBinding: found.storageBinding }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new SessionError(502, `SESSION_CREATE_FAILED: HTTP ${response.status}`);
      await response.text();
      found.status = 'active';
      await journal.save(found);
      return found;
    });
    res.json({ contextId: managed.contextId, status: managed.status });
  }));
  router.get(managementPath, management(async (_req, res, grant) => {
    const managed = await journal.transaction(grant.contextId, async existing => journal.owned(existing, grant));
    res.json({ contextId: managed.contextId, status: managed.status });
  }));
  router.get(`${managementPath}/runtime`, management(async (_req, res, grant) => {
    const managed = await journal.transaction(grant.contextId, async existing => journal.owned(existing, grant));
    if (managed.status !== 'active') throw new SessionError(409, 'SESSION_CONTEXT_NOT_ACTIVE');
    const response = await fetch(`${baseUrl}/sessions/${encodeURIComponent(managed.sessionId)}/runtime`, {
      headers: localHeaders(managed), signal: AbortSignal.timeout(5000), redirect: 'error',
    });
    res.set('Cache-Control', 'no-store');
    res.status(response.status).json(await response.json());
  }));
  const stopOperations = async (managed: ManagedContext, runId?: string): Promise<boolean> => {
    if (runId !== undefined && !Object.prototype.hasOwnProperty.call(managed.operations, runId)) {
      throw new SessionError(404, 'SESSION_OPERATION_NOT_FOUND');
    }
    const operations = runId ? [managed.operations[runId]] : Object.values(managed.operations);
    let stopped = true;
    for (const operation of operations) {
      const requiresConfirmation = operation.stopConfirmed !== true
        && ['running', 'outcome_unknown', 'canceled'].includes(operation.status);
      if (operation.taskId) executor.interruptTask(operation.taskId);
      if (!requiresConfirmation) continue;
      try {
        const response = await fetch(`${baseUrl}/sessions/${encodeURIComponent(managed.sessionId)}/abort`, {
          method: 'POST', headers: localHeaders(managed),
          body: JSON.stringify({ runId: operation.runId, reason: 'a2a_cancel' }),
          signal: AbortSignal.timeout(5000),
        });
        const result = await response.json() as { stopped?: boolean };
        if (!response.ok || result.stopped !== true) stopped = false;
        else {
          await journal.transaction(managed.contextId, async () => {
            operation.stopConfirmed = true;
            await journal.save(managed);
          });
        }
      } catch { stopped = false; }
    }
    return stopped;
  };
  router.post(`${managementPath}/cancel`, management(async (req, res, grant) => {
    if (req.body?.runId !== undefined && (typeof req.body.runId !== 'string' || !req.body.runId)) {
      throw new SessionError(400, 'SESSION_RUN_ID_INVALID');
    }
    const managed = await journal.transaction(grant.contextId, async existing => journal.owned(existing, grant));
    const stopped = await stopOperations(managed, req.body?.runId);
    res.status(stopped ? 200 : 202).json({ stopped });
  }));
  router.get(`${managementPath}/operations/:runId`, management(async (req, res, grant) => {
    const managed = await journal.transaction(grant.contextId, async existing => journal.owned(existing, grant));
    const operation = Object.prototype.hasOwnProperty.call(managed.operations, String(req.params.runId))
      ? managed.operations[String(req.params.runId)] : undefined;
    if (!operation) throw new SessionError(404, 'SESSION_OPERATION_NOT_FOUND');
    res.json({ taskId: operation.taskId ?? null, status: operation.status });
  }));
  router.delete(managementPath, management(async (_req, res, grant) => {
    const managed = await journal.transaction(grant.contextId, async existing => {
      const found: ManagedContext = existing ? journal.owned(existing, grant) : {
        contextId: grant.contextId, owner: grantOwner(grant),
        sessionId: grant.contextId, status: 'deleting', operations: {},
        storageBinding: grant.storageBinding,
        ...(grant.mode === 'delegated' ? { mode: grant.mode, legacyOwner: grant.subject } : {}),
      };
      if (found.status !== 'deleted') { found.status = 'deleting'; await journal.save(found); }
      return found;
    });
    if (managed.status === 'deleted') return res.json({ contextId: managed.contextId, status: 'deleted' });
    await stopOperations(managed);
    let complete = false;
    try {
      const response = await fetch(`${baseUrl}/sessions/${encodeURIComponent(managed.sessionId)}`, {
        method: 'DELETE', headers: localHeaders(managed), signal: AbortSignal.timeout(10_000),
      });
      complete = response.status === 200;
      await response.text();
    } catch { /* The tombstone remains until deletion is confirmed. */ }
    if (complete) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        complete = await Promise.race([
          (async () => {
            await executor.cancelContext(grant.contextId, managed.mode === 'delegated' ? undefined : grantIdentity(grant), managed.legacyOwner);
            await handler.settleContext(grant.contextId);
            await taskStore.flush?.();
            if (managed.legacyOwner) {
              if (!taskStore.deleteOwnerContext) throw new Error('Scoped delegated Task cleanup is unavailable');
              await taskStore.deleteOwnerContext(grant.contextId, managed.legacyOwner);
            } else await taskStore.deleteContext?.(grant.contextId, grantIdentity(grant));
            return true;
          })(),
          new Promise<false>(resolve => { timeout = setTimeout(() => resolve(false), 5000); }),
        ]);
      } catch { complete = false; }
      finally { if (timeout) clearTimeout(timeout); }
      if (complete) {
        await journal.transaction(grant.contextId, async () => {
          managed.operations = {};
          managed.status = 'deleted';
          await journal.save(managed);
        });
      }
    }
    return res.status(complete ? 200 : 202).json({ contextId: managed.contextId, status: managed.status });
  }));
  for (const feature of ['steer', 'follow-up']) {
    router.post(`${managementPath}/${feature}`, management(async (req, res, grant) => {
      const { runId, message } = req.body ?? {};
      if (typeof runId !== 'string' || typeof message !== 'string' || !message.trim()) {
        throw new SessionError(400, 'SESSION_CONTROL_INVALID');
      }
      const managed = await journal.transaction(grant.contextId, async existing => journal.owned(existing, grant));
      if (managed.status !== 'active') throw new SessionError(409, 'SESSION_CONTEXT_NOT_ACTIVE');
      const operation = Object.prototype.hasOwnProperty.call(managed.operations, runId) ? managed.operations[runId] : undefined;
      if (!operation || operation.status !== 'running') throw new SessionError(409, 'SESSION_OPERATION_NOT_RUNNING');
      const response = await fetch(`${baseUrl}/sessions/${encodeURIComponent(managed.sessionId)}/${feature}`, {
        method: 'POST', headers: localHeaders(managed), body: JSON.stringify({ runId: operation.runId, message }),
        signal: AbortSignal.timeout(10_000),
      });
      res.status(response.status).type('application/json').send(await response.text());
    }));
  }
  router.post(`${managementPath}/compact`, management(async () => { throw new SessionError(501, 'SESSION_USE_COMPACTION_MESSAGE'); }));
  router.cleanupSession = async (contextId, sessionOwner) => {
    const managed = await journal.transaction(contextId, async existing => existing);
    const legacyOwner = managed?.legacyOwner ?? (!managed ? sessionOwner : undefined);
    const ownerIdentity = managed && managed.mode !== 'delegated' ? `${managed.owner}:${digest(contextId)}` : undefined;
    await executor.cancelContext(contextId, ownerIdentity, legacyOwner);
    await handler.settleContext(contextId);
    await taskStore.flush?.();
    if (legacyOwner) {
      if (!taskStore.deleteOwnerContext) throw new Error('Scoped delegated Task cleanup is unavailable');
      await taskStore.deleteOwnerContext(contextId, legacyOwner);
    } else await taskStore.deleteContext?.(contextId, ownerIdentity);
  };
  router.use('/protocol', restHandler({ requestHandler: handler, userBuilder }));
  return router;
}
