import { setTimeout as delay } from 'node:timers/promises';
import { Role, TaskState, type AgentCard, type Part, type SendMessageRequest, type StreamResponse } from '@a2a-js/sdk';
import { CONTAINER_FILE_ROOT, FILE_ROOT } from '../config.js';
import { sharedContainerPath, type FileService } from '../files/file-service.js';
import type { FileReference } from '../files/shared-storage.js';
import type { DelegationArtifact } from '../types.js';
import { timeoutSignal } from '../utils/execution-policy.js';
import { StreamFailure } from '../utils/sse.js';
import { createPeerClient, type ResolvedAgentCard } from './card.js';
import { boundedOutputResponse, importStandardOutputs, splitParts, StandardOutputs, standardOutputModes, supportsSecurity } from './standard-output.js';

interface StandardMessageRequest {
  messageId: string;
  contextId?: string;
  taskId?: string;
  prompt: string;
  fileRefs?: FileReference[];
  files?: FileService;
  owner?: string;
  deadlineAt: number;
  signal: AbortSignal;
  headers: Record<string, string>;
  anonymous: boolean;
  cancelTimeoutMs: number;
  direct?: boolean;
  progress?: (delta: string) => void;
}

interface StandardMessageResult {
  text: string;
  contextId?: string;
  inputTaskId?: string;
  artifacts: DelegationArtifact[];
}

export function validateStandardCard(card: AgentCard, anonymous: boolean): void {
  if (card.capabilities?.extensions.some(extension => extension.required))
    throw new StreamFailure('TARGET_INCOMPATIBLE', 'Standard messages cannot satisfy a required A2A extension');
  if (!supportsSecurity(card, card.securityRequirements, anonymous))
    throw new StreamFailure('TARGET_INCOMPATIBLE', 'No supported credential for this Agent Card');
  standardOutputModes(card, true, ['text/plain'], anonymous);
}

const invalidIdentity = () => new StreamFailure('TARGET_ERROR', 'Remote A2A identity is missing or changed');
const validId = (id: string) => Boolean(id && id.length <= 1024 && id.trim() === id && !/[\x00-\x1f\x7f]/.test(id) && id !== '.' && id !== '..');
const working = (state?: TaskState) => state === TaskState.TASK_STATE_SUBMITTED || state === TaskState.TASK_STATE_WORKING;

/** Only owner-verified, locally imported Parts may generate platform cards or workspace links. */
function plainText(text: string): string {
  return text.replace(/(`{3,}|~{3,})([^\r\n]*)/g, (line, fence, info) =>
    /file-card|interactive-card|[\\&]/i.test(info) ? `${fence}text` : line)
    .replace(/!?\[([^\[\]\r\n]*)\]\((?!https?:\/\/|mailto:|#)[^\[\]()\r\n]+\)/gi, '$1')
    .replace(/^ {0,3}\[([^\[\]\r\n]+)\]:[ \t]*(\S[^\r\n]*)$/gm, (line, label, link) =>
      /^<?(?:https?:\/\/|mailto:|#)/i.test(link) ? line : `[${label}]`);
}

async function messageParts(card: AgentCard, request: StandardMessageRequest, signal: AbortSignal) {
  const { files, owner, anonymous, fileRefs = [] } = request;
  let prompt = request.prompt;
  if (fileRefs.length > 32) throw new StreamFailure('ATTACHMENT_UNSUPPORTED', 'Too many input files');
  if (fileRefs.length && (!owner || !files?.downloads.enabled))
    throw new StreamFailure('ATTACHMENT_UNSUPPORTED', 'External attachments require an authenticated owner and a reachable download service');
  const records = await Promise.all(fileRefs.map(ref => files!.resolveReference(ref, owner!)));
  const modes = standardOutputModes(card, Boolean(files), ['text/plain', ...records.map(r => r.mimeType)], anonymous);
  const paths = records.flatMap(record => [sharedContainerPath(record.storagePath),
    `${FILE_ROOT.replaceAll('\\', '/')}/${record.storagePath}`, record.relativePath!].map(path => ({ path, name: record.originalName })));
  for (const { path, name } of paths.sort((a, b) => b.path.length - a.path.length)) {
    if (path.includes('/')) prompt = prompt.replaceAll(path, () => name).replaceAll(path.replaceAll('/', '\\'), () => name);
  }
  const normalized = prompt.replaceAll('\\', '/').toLowerCase();
  if ([FILE_ROOT, CONTAINER_FILE_ROOT, '/agent-data'].some(root => normalized.includes(root.replaceAll('\\', '/').toLowerCase().replace(/\/+$/, '') + '/'))
    || /(?:file:\/\/|\b[a-z]:[\\/]|\\\\[^\\/\s]+[\\/])/i.test(prompt))
    throw new StreamFailure('ATTACHMENT_UNSUPPORTED', 'Select the attachment instead of sending a local filesystem path');
  const parts: Part[] = [{ content: { $case: 'text', value: prompt }, metadata: {}, filename: '', mediaType: 'text/plain' }];
  for (const record of records) {
    signal.throwIfAborted();
    const { url, filename, mediaType } = await files!.downloads.issue(record, request.deadlineAt);
    parts.push({ content: { $case: 'url', value: url }, filename, mediaType, metadata: {} });
  }
  return { parts, modes };
}

export async function sendStandardMessage(target: ResolvedAgentCard, request: StandardMessageRequest): Promise<StandardMessageResult> {
  validateStandardCard(target.card, request.anonymous);
  request.signal.throwIfAborted();
  if (request.deadlineAt <= Date.now()) throw new StreamFailure('TIMEOUT', 'Message deadline has expired');
  if (!validId(request.messageId) || (request.contextId && !validId(request.contextId))
    || (request.taskId && (!request.contextId || !validId(request.taskId)))) throw invalidIdentity();
  const lifetime = timeoutSignal(request.deadlineAt - Date.now(), request.signal, 'TIMEOUT');
  try { return await exchange(target, request, lifetime.signal); }
  catch (error) { lifetime.signal.throwIfAborted(); throw error; }
  finally { lifetime.dispose(); }
}

async function exchange(target: ResolvedAgentCard, request: StandardMessageRequest, signal: AbortSignal): Promise<StandardMessageResult> {
  const { parts, modes } = await messageParts(target.card, request, signal);
  const client = await createPeerClient(target, boundedOutputResponse);
  const options = { signal, serviceParameters: request.anonymous ? {} : request.headers };
  const outgoing: SendMessageRequest = {
    tenant: '', metadata: {},
    message: { role: Role.ROLE_USER, messageId: request.messageId, contextId: request.contextId ?? '', taskId: request.taskId ?? '',
      parts, metadata: {}, extensions: [], referenceTaskIds: [] },
    configuration: { acceptedOutputModes: modes, taskPushNotificationConfig: undefined, returnImmediately: false },
  };
  const outputs = new StandardOutputs();
  let contextId = request.contextId;
  let taskId: string | undefined;
  let terminal = false;
  let progressText = '';
  const bindContext = (context: string) => {
    if (!validId(context) || (contextId && contextId !== context)) throw invalidIdentity();
    contextId = context;
  };
  const bindTask = (id: string, context: string) => {
    if (!validId(id) || (taskId && taskId !== id) || (request.taskId && request.taskId !== id)) throw invalidIdentity();
    bindContext(context);
    taskId = id;
  };
  const progress = (text: string) => {
    if (!request.direct && request.progress && text.length > progressText.length && text.startsWith(progressText)) {
      request.progress(text.slice(progressText.length));
      progressText = text;
    }
  };
  async function* responses(): AsyncGenerator<StreamResponse> {
    if (target.card.capabilities?.streaming) {
      yield* client.sendMessageStream(outgoing, options);
      return;
    }
    // Choose once: a disconnected POST must never be resubmitted on another transport.
    const response = await client.sendMessage(outgoing, options);
    if ('messageId' in response) {
      yield { payload: { $case: 'message', value: response } };
      return;
    }
    let task = response;
    for (;;) {
      yield { payload: { $case: 'task', value: task } };
      if (!working(task.status?.state)) return;
      await delay(500, undefined, { signal });
      task = await client.getTask({ id: task.id, tenant: '', historyLength: 0 }, options);
    }
  }
  async function completed(output: ReturnType<typeof splitParts>, fallback = ''): Promise<StandardMessageResult> {
    terminal = true;
    const text = plainText(output.text || fallback);
    const artifacts = output.files.length
      ? await importStandardOutputs(output.files, request.files, request.owner, target.cardUrl, modes, signal) : [];
    progress(text);
    return { text, contextId, artifacts };
  }
  try {
    signal.throwIfAborted();
    for await (const { payload } of responses()) {
      signal.throwIfAborted();
      if (!payload) throw new StreamFailure('TARGET_ERROR', 'Missing A2A response payload');
      if (payload.$case === 'message') {
        const message = payload.value;
        if (taskId || !validId(message.messageId) || message.role !== Role.ROLE_AGENT
          || (message.taskId && !validId(message.taskId)) || (request.taskId && request.taskId !== message.taskId))
          throw new StreamFailure('TARGET_ERROR', 'Expected a standalone Agent Message');
        if (message.contextId) bindContext(message.contextId);
        return await completed(splitParts(message.parts));
      }
      if (payload.$case === 'artifactUpdate') {
        bindTask(payload.value.taskId, payload.value.contextId);
        outputs.update(payload.value.artifact, payload.value.append, payload.value.lastChunk);
        if (!request.direct) progress(plainText(outputs.contents().text));
        continue;
      }
      if (payload.$case === 'task') {
        bindTask(payload.value.id, payload.value.contextId);
        outputs.snapshot(payload.value.artifacts);
      } else {
        bindTask(payload.value.taskId, payload.value.contextId);
      }
      const { state, message } = payload.value.status ?? {};
      if (working(state)) {
        if (!request.direct) progress(plainText(outputs.contents().text));
        continue;
      }
      if (message && (message.role !== Role.ROLE_AGENT || (message.taskId && message.taskId !== taskId)
        || (message.contextId && message.contextId !== contextId))) throw invalidIdentity();
      const note = splitParts(message?.parts ?? []);
      if (state === TaskState.TASK_STATE_COMPLETED) {
        const output = outputs.contents();
        return await completed(output.files.length || output.text ? output : note, note.text);
      }
      terminal = true;
      const text = plainText(note.text);
      if (state === TaskState.TASK_STATE_INPUT_REQUIRED && request.direct)
        return { text: text || plainText(outputs.contents().text) || 'Remote agent requires further input', contextId, inputTaskId: taskId, artifacts: [] };
      if (state === TaskState.TASK_STATE_INPUT_REQUIRED || state === TaskState.TASK_STATE_AUTH_REQUIRED) {
        const auth = state === TaskState.TASK_STATE_AUTH_REQUIRED;
        throw new StreamFailure(auth ? 'TARGET_AUTH_REQUIRED' : 'TARGET_INPUT_REQUIRED',
          text || (auth ? 'Remote agent requires authentication' : 'Remote agent requires further input'));
      }
      if (state === TaskState.TASK_STATE_FAILED || state === TaskState.TASK_STATE_CANCELED || state === TaskState.TASK_STATE_REJECTED) {
        const coded = /^([A-Z][A-Z0-9_]{0,63}):\s*/.exec(text);
        throw new StreamFailure(state === TaskState.TASK_STATE_CANCELED ? 'CANCELLED' : coded?.[1] ?? 'REMOTE_ERROR',
          (coded ? text.slice(coded[0].length) : text) || 'Remote A2A task failed');
      }
      throw new StreamFailure('TARGET_ERROR', 'Remote A2A Task has an unsupported status');
    }
    throw new StreamFailure('STREAM_INCOMPLETE', 'Agent stream ended before the Task finished');
  } catch (error) {
    if (signal.aborted && taskId && !terminal) {
      // Best effort, scoped to a verified Task; cancelling a local wait is not confirmation from the peer.
      try { await client.cancelTask({ tenant: '', id: taskId, metadata: {} },
        { ...options, signal: AbortSignal.timeout(request.cancelTimeoutMs) }); } catch { /* cancellation unconfirmed */ }
    }
    throw error;
  }
}
