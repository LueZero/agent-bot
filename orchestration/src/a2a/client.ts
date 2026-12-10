import { nanoid } from 'nanoid';
import { Readable } from 'node:stream';
import { A2A_SHARED_SECRET, ORCHESTRATOR_BASE_URL, STORAGE_DOMAIN_ID } from '../config.js';
import type { AgentRegistry } from '../orchestrator/agent-registry.js';
import { isSessionClosed, type SessionStore } from '../session/session-store.js';
import type { A2ARequest, A2AResult, DelegationArtifact, TokenUsage } from '../types.js';
import type { FileService } from '../files/file-service.js';
import { artifactHandoff, receiveArtifacts, rewriteArtifactCards } from '../orchestrator/delegation-artifacts.js';
import { eventLog } from '../logger.js';
import { consumeSSE, StreamFailure } from '../utils/sse.js';
import { failureCode, RUN_ID_PATTERN } from '../utils/request-lifecycle.js';
import { isValidSessionId, makeChildSessionId } from '../orchestrator/delegation-capability.js';
import { readNodePolicy } from '../orchestrator/execution-policy.js';
import { abortTimeoutMs, failureMessage, restrictPolicy, policyRevision, timeoutSignal } from '../utils/execution-policy.js';
import { Role, TaskState } from '@a2a-js/sdk';
import type { SendMessageRequest } from '@a2a-js/sdk';
import { withA2AExtensions } from '@a2a-js/sdk/client';
import { createPeerClient, fetchAgentCard, type ResolvedAgentCard } from './card.js';

import { SHARED_FILES_EXTENSION, issueStorageGrant } from '../files/shared-storage.js';
import { SESSION_EXTENSION, sessionBindingFromCard } from './session-client.js';
import { sendStandardMessage, validateStandardCard } from './standard-message.js';
import { supportsSecurity } from './standard-output.js';

const DELEGATION_EXTENSION = 'urn:iotbot:delegation:v1';
const DELEGATION_EVENTS_EXTENSION = 'urn:iotbot:delegation-events:v1';

type SendEvent = (event: Record<string, unknown>) => void;

export class A2AClient {
  private readonly results = new Map<string, A2AResult>();

  constructor(
    private readonly agentRegistry: AgentRegistry,
    private readonly sessionStore?: SessionStore,
    private readonly fileService?: FileService,
  ) {}

  private _setResult(callId: string, result: A2AResult): void {
    this.results.set(callId, result);
    setTimeout(() => this.results.delete(callId), 5 * 60 * 1000).unref();
  }

  getResult(callId: string): A2AResult | undefined { return this.results.get(callId); }

  call(req: A2ARequest, signal?: AbortSignal): Promise<A2AResult> {
    return this.execute(req, undefined, signal);
  }

  callStream(req: A2ARequest, onEvent: SendEvent, signal?: AbortSignal): Promise<A2AResult> {
    return this.execute(req, onEvent, signal);
  }

  private async execute(req: A2ARequest, onEvent?: SendEvent, externalSignal?: AbortSignal): Promise<A2AResult> {
    const agent = this.agentRegistry.getA2A(req.toAgentId);
    const agentId = agent?.id ?? req.toAgentId;
    const sessionId = req.childSessionId ?? makeChildSessionId(req.fromSessionId, agentId);
    const runId = req.runId ?? nanoid();
    const traceId = req.traceId ?? nanoid(12);
    const localPolicy = readNodePolicy();
    const policy = restrictPolicy(localPolicy, req.executionPolicy);
    const deadlineAt = Math.min(req.deadlineAt ?? Infinity, Date.now() + (req.timeoutMs ?? policy.delegationTimeoutMs), Date.now() + Math.min(policy.runTimeoutMs, policy.delegationTimeoutMs));
    const lifetime = timeoutSignal(deadlineAt - Date.now(), externalSignal, 'TIMEOUT');
    const signal = lifetime.signal;
    const authenticatedUser = req.forwardedUserId ?? this.sessionStore?.get(req.fromSessionId)?.userId;
    const userId = authenticatedUser ?? `a2a:${req.fromAgentId}`;
    const request = { ...req, executionPolicy: policy, toAgentId: agentId, childSessionId: sessionId, runId, traceId, deadlineAt, forwardedUserId: userId };
    const result: A2AResult = {
      callId: runId, runId, childSessionId: sessionId,
      fromAgentId: req.fromAgentId, fromSessionId: req.fromSessionId, toAgentId: agentId, status: 'running', startedAt: Date.now(),
      policy, policyRevision: policyRevision(policy), localPolicyRevision: policyRevision(localPolicy),
    };
    const send: SendEvent = event => onEvent?.({
      ...event, delegatedTo: agentId, delegationCallId: runId, runId, childSessionId: sessionId, traceId,
    });
    let sharedTarget = false;
    let standardCompleted = false;
    let paths: string[] = [];
    let remoteArtifacts: DelegationArtifact[] | undefined;
    let undelivered: string[] | undefined;
    let skipRunPersistence = false;
    let dispatchStarted = false;
    try {
      signal.throwIfAborted();
      if (deadlineAt <= Date.now()) throw new StreamFailure('TIMEOUT', 'Delegation deadline has expired');
      if (!isValidSessionId(sessionId)) throw new StreamFailure('INVALID_SESSION', 'Invalid child session ID');
      if (!RUN_ID_PATTERN.test(runId)) throw new StreamFailure('INVALID_RUN', 'Invalid run ID');
      if (this.sessionStore) {
        const source = this.sessionStore.getByAgent(req.fromSessionId, req.fromAgentId);
        if (!source || source.mode !== 'direct' || source.userId !== userId || isSessionClosed(source)) {
          skipRunPersistence = true;
          throw new StreamFailure('SESSION_CLOSED', 'Delegation source Session is unavailable or closed');
        }
      }
      const existing = this.sessionStore?.getByAgent(sessionId, agentId);
      const endpoint = existing?.agentEndpoint ?? agent?.endpoint;
      const remoteCardUrl = existing?.a2aCleanup?.cardUrl ?? existing?.a2aCardUrl ?? (endpoint ? undefined : agent?.a2a?.cardUrl);
      const publicPeer = existing?.a2aPublicPeer === true || agent?.a2a?.auth === 'none';
      if (existing && isSessionClosed(existing)) {
        skipRunPersistence = true;
        throw new StreamFailure('SESSION_CLOSED', 'The delegated session is archived or being deleted');
      }
      if (this.sessionStore && !existing) {
        // Record before dispatch: a failed first remote call must remain discoverable and deletable.
        await this.sessionStore.create({
          sessionId, userId, agentId, mode: 'delegated', storageUserId: req.storageBinding?.storageUserId ?? userId,
          parentSessionId: req.fromSessionId, parentAgentId: req.parentAgentId ?? req.fromAgentId,
          ...(remoteCardUrl ? { a2aCardUrl: remoteCardUrl } : { agentEndpoint: endpoint }),
          ...(publicPeer ? { a2aPublicPeer: true } : {}),
        });
      } else {
        await this.sessionStore?.touch?.(sessionId, agentId);
      }
      await this.sessionStore?.recordRun?.(sessionId, runId, { ...result, userId, traceId, parentRunId: req.parentRunId, deadlineAt });
      send({ type: 'delegation_start', policy, policyRevision: result.policyRevision });
      eventLog.a2a('delegate:start', `${req.fromAgentId} -> ${agentId}`, { session: sessionId, runId, traceId });


      const cardUrl = remoteCardUrl ?? (endpoint ? endpoint.replace(/\/+$/, '') + '/.well-known/agent-card.json' : undefined);
      if (!cardUrl) throw new StreamFailure('TARGET_UNAVAILABLE', 'Agent has no endpoint or Card URL');
      if (request.resolvedAttachments?.length && !request.fileRefs?.length) throw new StreamFailure('ATTACHMENT_UNSUPPORTED', 'Raw attachment paths require validated shared file references');
      const connection = timeoutSignal(policy.connectTimeoutMs, signal);
      let target: ResolvedAgentCard;
      const serviceHeaders: Record<string, string> = publicPeer ? {} : { 'X-A2A-Secret': A2A_SHARED_SECRET, 'X-Forwarded-User': userId };
      try { target = await fetchAgentCard(cardUrl, connection.signal, serviceHeaders); }
      finally { connection.dispose(); }
      const profile = publicPeer ? undefined : target.card.capabilities?.extensions.find(item => item.uri === DELEGATION_EXTENSION);
      const shared = target.card.capabilities?.extensions.find(item => item.uri === SHARED_FILES_EXTENSION);
      sharedTarget = Boolean(profile) && shared?.params?.storageDomainId === STORAGE_DOMAIN_ID;
      const portable = Boolean(request.fileRefs?.length && !sharedTarget);
      const delegationProfile = Boolean(profile) && !portable;
      if (delegationProfile && !target.card.capabilities?.streaming)
        throw new StreamFailure('TARGET_INCOMPATIBLE', 'Platform delegation requires A2A streaming for its progress and handoff events');
      if (portable && profile && shared) throw new StreamFailure('ATTACHMENT_UNSUPPORTED', 'Platform Runner requires a matching shared storage domain for file inputs');
      if (existing?.a2aCleanup && !delegationProfile)
        throw new StreamFailure('TARGET_INCOMPATIBLE', 'Previously bound delegated lifecycle is unavailable');
      if (existing?.standardPeer && delegationProfile)
        throw new StreamFailure('TARGET_INCOMPATIBLE', 'Previously standard Agent changed its delegation profile');
      if (!delegationProfile) {
        validateStandardCard(target.card, publicPeer);
        if (!profile) await this.sessionStore?.markStandardPeer?.(sessionId, agentId);
      } else {
        if (target.card.capabilities?.extensions.some(extension => extension.required))
          throw new StreamFailure('TARGET_INCOMPATIBLE', 'Delegation cannot satisfy the required A2A extension');
        if (!supportsSecurity(target.card, target.card.securityRequirements, false))
          throw new StreamFailure('TARGET_INCOMPATIBLE', 'No supported credential for this Agent Card');
      }
      let inputs = request.fileRefs ?? [];
      const owner = request.storageBinding?.storageUserId ?? authenticatedUser;
      if (sharedTarget && inputs.length) {
        if (!this.fileService || !owner) throw new StreamFailure('ATTACHMENT_UNSUPPORTED', 'Shared attachment authorization is unavailable');
        inputs = this.fileService.authorizeToolInputs(inputs, owner, deadlineAt);
      }
      const targetId = typeof profile?.params?.agentId === 'string' ? profile.params.agentId : agentId;
      const lifecycle = target.card.capabilities?.extensions.find(item => item.uri === SESSION_EXTENSION);
      if (!portable && remoteCardUrl && profile && (existing?.a2aCleanup || lifecycle?.params?.delegatedDeletion === true)) {
        const binding = sessionBindingFromCard(target, sessionId, 'delegated');
        if (binding.agentId !== targetId) throw new StreamFailure('TARGET_INCOMPATIBLE', 'Delegation and lifecycle identities differ');
        if (existing?.a2aCleanup && ['managementUrl', 'interfaceUrl', 'agentId', 'storageDomainId'].some(key =>
          binding[key as keyof typeof binding] !== existing.a2aCleanup![key as keyof typeof binding])) {
          throw new StreamFailure('TARGET_INCOMPATIBLE', 'Delegated lifecycle binding changed');
        }
        await this.sessionStore?.bindA2ACleanup?.(sessionId, agentId, binding);
      }
      if (this.sessionStore && (!this.sessionStore.getByAgent(sessionId, agentId) || isSessionClosed(this.sessionStore.getByAgent(sessionId, agentId)!))) {
        throw new StreamFailure('SESSION_CLOSED', 'Delegation was deleted before dispatch');
      }
      let prompt = request.prompt;
      for (const file of [...(request.resolvedAttachments ?? [])].sort((a, b) => b.containerPath.length - a.containerPath.length)) {
        if (file.containerPath) {
          prompt = prompt.replaceAll(file.containerPath, () => file.originalName)
            .replaceAll(file.containerPath.replaceAll('\\', '/'), () => file.originalName);
        }
      }
      if (delegationProfile) {
        const outgoing = { ...request, prompt, fileRefs: inputs, toAgentId: targetId,
          storageBinding: request.storageBinding ?? { storageDomainId: STORAGE_DOMAIN_ID, storageUserId: userId } };
        dispatchStarted = true;
        ({ paths, remoteArtifacts, undelivered } = await this.dispatchManaged(target, outgoing, serviceHeaders, signal, result, send));
      } else {
        const peerContext = existing?.standardPeerContext;
        if (peerContext && peerContext.interfaceUrl !== target.interfaceUrl)
          throw new StreamFailure('TARGET_INCOMPATIBLE', 'Previously bound standard delegation endpoint changed');
        dispatchStarted = true;
        const standard = await sendStandardMessage(target, {
          messageId: nanoid(), contextId: peerContext?.contextId, prompt, fileRefs: inputs, files: this.fileService, owner, deadlineAt, signal,
          headers: serviceHeaders, anonymous: publicPeer, cancelTimeoutMs: abortTimeoutMs(policy),
          progress: delta => send({ type: 'text_delta', delta }),
        });
        if (!profile && standard.contextId && !peerContext)
          await this.sessionStore?.markStandardPeer?.(sessionId, agentId, { interfaceUrl: target.interfaceUrl, contextId: standard.contextId });
        if (standard.artifacts.length) result.artifacts = standard.artifacts;
        result.result = standard.text + artifactHandoff(request, standard.artifacts);
        standardCompleted = Boolean(result.result.trim());
      }
      signal.throwIfAborted();
      if (!sharedTarget && (paths.length || remoteArtifacts?.length)) {
        // Platform path manifests are only meaningful inside the negotiated shared-storage domain.
        const names = [...paths, ...(remoteArtifacts ?? []).map(item => item.originalName)];
        undelivered = [...(undelivered ?? []), ...names].slice(0, 20);
        const text = remoteArtifacts ? (result.result ?? '').split('\n\n[Delivered artifacts]\n')[0] : result.result ?? '';
        result.result = `${text}\n\n[產物未連結] 目標未宣告相容共用儲存域，檔案仍在對方環境：${names.join(', ')}`;
        paths = [];
        remoteArtifacts = undefined;
      }
      if (undelivered?.length) result.undeliveredFiles = undelivered;
      if (paths.length || remoteArtifacts?.length) {
        if (!this.fileService) throw new StreamFailure('ARTIFACT_FAILED', 'Artifact storage is unavailable');
        result.artifacts = await receiveArtifacts(this.fileService, { ...request, storageBinding: request.storageBinding ?? { storageDomainId: STORAGE_DOMAIN_ID, storageUserId: userId } }, '', paths, remoteArtifacts, signal);
        const text = remoteArtifacts ? (result.result ?? '').split('\n\n[Delivered artifacts]\n')[0] : result.result ?? '';
        result.result = rewriteArtifactCards(text, request, result.artifacts) + artifactHandoff(request, result.artifacts);
      }
      result.status = 'done';
    } catch (error) {
      result.status = 'error';
      result.errorCode = failureCode(error, signal);
      result.errorPhase ??= error && typeof error === 'object' && 'phase' in error ? String(error.phase) : 'transport';
      result.errorMessage = error instanceof StreamFailure ? error.message : failureMessage(result.errorCode, error);
      // Any uncertain transport outcome after dispatch requires run-scoped cleanup, not just timeout.
      eventLog.a2a('delegate:error', `${req.fromAgentId} -> ${agentId}: ${result.errorMessage}`, { runId, traceId });
    } finally {
      lifetime.dispose();
      result.finishedAt = Date.now();
      this._setResult(runId, result);
      try {
        if (!skipRunPersistence && isValidSessionId(sessionId) && RUN_ID_PATTERN.test(runId)) {
          await this.sessionStore?.recordRun?.(sessionId, runId, { ...result, userId, traceId, parentRunId: req.parentRunId, deadlineAt });
        }
      } catch (error) {
        result.status = 'error';
        result.errorCode = 'RUN_STATE_FAILED';
        result.errorMessage = `Unable to persist delegation state: ${String(error)}`;
        console.error(result.errorMessage);
      }
    }
    send(result.status === 'done'
      ? { type: 'delegation_end', result: result.result, artifacts: result.artifacts, undeliveredFiles: result.undeliveredFiles, ...(standardCompleted ? { standardCompleted: true } : {}) }
      : { type: 'delegation_error', code: result.errorCode, message: result.errorMessage, ...(!dispatchStarted ? { notDispatched: true } : {}) });
    return result;
  }

  private async readStream(body: Readable | null, result: A2AResult, send: SendEvent, terminal = 'done'): Promise<{ paths: string[]; remoteArtifacts?: DelegationArtifact[]; undelivered?: string[] }> {
    if (!body) throw new StreamFailure('STREAM_INCOMPLETE', 'Missing agent response stream');
    const parts: string[] = [];
    let failure: StreamFailure | undefined;
    let paths: string[] = [];
    let remoteArtifacts: DelegationArtifact[] | undefined;
    let undelivered: string[] | undefined;
    await consumeSSE(body, event => {
      if (event.type === 'session_start' && event.policy && result.policy) {
        result.policy = restrictPolicy(result.policy, event.policy);
        result.policyRevision = policyRevision(result.policy);
      }
      if (event.type === 'text_delta' && typeof event.delta === 'string') parts.push(event.delta);
      if (event.type === 'done') result.usage = event.usage as TokenUsage | undefined;
      if (event.type === 'delegation_end' && typeof event.result === 'string' && !parts.length) {
        parts.push(event.result);
      }
      if (event.type === 'delegation_end' && Array.isArray(event.artifacts)) remoteArtifacts = event.artifacts as DelegationArtifact[];
      if (event.type === 'delegation_end' && Array.isArray(event.undeliveredFiles)) {
        undelivered = event.undeliveredFiles.filter((item): item is string => typeof item === 'string').slice(0, 20);
      }
      if (event.type === 'tool_end' && event.toolName === 'delegate_status' && event.isError !== true) {
        const details = event.details as { delegateStatus?: { artifacts?: unknown } } | undefined;
        const submitted = details?.delegateStatus?.artifacts;
        if (submitted !== undefined) {
          if (!Array.isArray(submitted) || submitted.some(item => typeof item !== 'string')) {
            throw new StreamFailure('ARTIFACT_FAILED', 'Invalid artifact manifest');
          }
          paths = submitted;
        }
      }
      if (event.type === 'error' || event.type === 'delegation_error') {
        result.errorPhase = typeof event.phase === 'string' ? event.phase : 'execution';
        failure = new StreamFailure(String(event.code ?? 'TARGET_ERROR'), String(event.message ?? 'Delegated agent failed'));
      }
      // The current hop owns its start/end envelope; inner progress keeps the same trace/run identity.
      if (event.type !== 'delegation_start' && event.type !== 'delegation_end' && event.type !== 'delegation_error') send(event);
    }, terminal);
    if (failure) throw failure;
    result.result = parts.join('');
    return { paths, remoteArtifacts, undelivered };
  }

  private async dispatchManaged(
    target: ResolvedAgentCard,
    request: A2ARequest,
    headers: Record<string, string>,
    signal: AbortSignal,
    result: A2AResult,
    send: SendEvent,
  ): Promise<{ paths: string[]; remoteArtifacts?: DelegationArtifact[]; undelivered?: string[] }> {
    const client = await createPeerClient(target);
    const shared = target.card.capabilities?.extensions.find(item => item.uri === SHARED_FILES_EXTENSION);
    const sharedMetadata = shared?.params?.storageDomainId === STORAGE_DOMAIN_ID && request.storageBinding
      ? { [SHARED_FILES_EXTENSION]: { inputs: request.fileRefs ?? [], storageGrant: issueStorageGrant(
        request.storageBinding, request.childSessionId!, request.toAgentId, ORCHESTRATOR_BASE_URL,
        request.deadlineAt ?? Date.now() + 120_000, A2A_SHARED_SECRET,
      ) } } : {};
    const { resolvedAttachments: _localAttachments, storageBinding: _binding, fileRefs: _refs,
      filePaths: _paths, shareFileIds: _ids, ...delegationEnvelope } = request;
    const messageRequest: SendMessageRequest = {
      tenant: '',
      metadata: {},
      message: {
        messageId: nanoid(),
        contextId: request.childSessionId ?? makeChildSessionId(request.fromSessionId, request.toAgentId),
        taskId: '',
        role: Role.ROLE_USER,
        parts: [{
          content: { $case: 'text', value: request.prompt },
          metadata: {},
          filename: '',
          mediaType: 'text/plain',
        }],
        metadata: { ...sharedMetadata, [DELEGATION_EXTENSION]: { ...delegationEnvelope, childSessionId: request.childSessionId, depth: 1 } },
        extensions: [DELEGATION_EXTENSION],
        referenceTaskIds: [],
      },
      configuration: {
        acceptedOutputModes: ['text/plain', 'application/json'],
        taskPushNotificationConfig: undefined,
        returnImmediately: false,
      },
    };
    withA2AExtensions(DELEGATION_EXTENSION, DELEGATION_EVENTS_EXTENSION)(headers);
    let taskId: string | undefined;
    let terminal = false;
    let streamedText = false;
    const textOf = (parts: Array<{ content?: { $case: string; value?: unknown } }> | undefined) =>
      (parts ?? []).map(part => part.content?.$case === 'text' ? String(part.content.value ?? '') : '').join('');
    const options = { signal, serviceParameters: headers };
    const frames = async function* () {
      const frame = (event: Record<string, unknown>) => `data: ${JSON.stringify(event)}\n\n`;
      const finish = function* (state: TaskState | undefined, message: string) {
        if (terminal || state === undefined) return;
        if (state === TaskState.TASK_STATE_COMPLETED) {
          terminal = true;
          yield frame({ type: 'delegation_end', result: streamedText ? undefined : message });
        } else if ([TaskState.TASK_STATE_FAILED, TaskState.TASK_STATE_CANCELED, TaskState.TASK_STATE_REJECTED].includes(state)) {
          const text = message || 'Remote A2A task failed';
          const codedError = /^([A-Z][A-Z0-9_]{0,63}):\s*/.exec(text);
          terminal = true;
          yield frame({
            type: 'delegation_error',
            code: state === TaskState.TASK_STATE_CANCELED ? 'CANCELLED' : codedError?.[1] ?? 'REMOTE_ERROR',
            message: codedError ? text.slice(codedError[0].length) : text,
          });
        } else if (state === TaskState.TASK_STATE_INPUT_REQUIRED || state === TaskState.TASK_STATE_AUTH_REQUIRED) {
          terminal = true;
          const auth = state === TaskState.TASK_STATE_AUTH_REQUIRED;
          yield frame({ type: 'delegation_error', code: auth ? 'TARGET_AUTH_REQUIRED' : 'TARGET_INPUT_REQUIRED',
            message: message || (auth ? 'Remote agent requires authentication' : 'Remote agent requires further input') });
        }
      };
      for await (const item of client.sendMessageStream(messageRequest, options)) {
        const payload = item.payload;
        if (payload?.$case === 'message') {
          const text = textOf(payload.value.parts);
          if (text) { streamedText = true; yield frame({ type: 'text_delta', delta: text }); }
          yield* finish(TaskState.TASK_STATE_COMPLETED, text);
          return;
        }
        if (payload?.$case === 'task') {
          taskId = payload.value.id;
          yield* finish(payload.value.status?.state, textOf(payload.value.status?.message?.parts));
          if (terminal) return;
          continue;
        }
        if (payload?.$case !== 'statusUpdate') continue;
        const events = payload.value.metadata?.[DELEGATION_EVENTS_EXTENSION];
        if (Array.isArray(events)) {
          for (const event of events) {
            if (!event || typeof event !== 'object') continue;
            const type = (event as Record<string, unknown>).type;
            if (type === 'delegation_end' || type === 'delegation_error') terminal = true;
            if (type === 'text_delta') streamedText = true;
            yield frame(event as Record<string, unknown>);
          }
        }
        yield* finish(payload.value.status?.state, textOf(payload.value.status?.message?.parts));
        if (terminal) return;
      }
    };
    try {
      return await this.readStream(Readable.from(frames()), result, send, 'delegation_end');
    } catch (error) {
      if (signal.aborted && taskId && !terminal) {
        try {
          await client.cancelTask(
            { tenant: '', id: taskId, metadata: {} },
            { signal: AbortSignal.timeout(abortTimeoutMs(result.policy ?? readNodePolicy())), serviceParameters: headers },
          );
        } catch (cancelError) {
          console.warn(`[A2AClient] Remote cancel unconfirmed ${taskId}: ${String(cancelError)}`);
        }
      }
      throw error;
    }
  }

}
