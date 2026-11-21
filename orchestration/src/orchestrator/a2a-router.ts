import { nanoid } from 'nanoid';
import fetch from 'node-fetch';
import type { Readable } from 'node:stream';
import { A2A_SHARED_SECRET, ORCHESTRATOR_BASE_URL, REMOTE_ORCHESTRATORS } from '../config.js';
import type { AgentRegistry } from './agent-registry.js';
import { isSessionClosed, type SessionStore } from '../session/session-store.js';
import type { A2ARequest, A2AResult, DelegationArtifact, TokenUsage } from '../types.js';
import type { FileService } from '../files/file-service.js';
import { artifactHandoff, receiveArtifacts, rewriteArtifactCards } from './delegation-artifacts.js';
import { eventLog } from '../logger.js';
import { runnerAuthHeaders } from '../utils/runner-auth.js';
import { consumeSSE, StreamFailure } from '../utils/sse.js';
import { failureCode, fetchWithHeaderTimeout, RUN_ID_PATTERN } from '../utils/request-lifecycle.js';
import { isValidSessionId, makeChildSessionId } from './delegation-capability.js';
import { readNodePolicy } from './execution-policy.js';
import { abortTimeoutMs, failureMessage, restrictPolicy, policyRevision, timeoutSignal } from '../utils/execution-policy.js';

type SendEvent = (event: Record<string, unknown>) => void;

export class A2ARouter {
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
    const userId = req.forwardedUserId ?? this.sessionStore?.get(req.fromSessionId)?.userId ?? `a2a:${req.fromAgentId}`;
    const request = { ...req, executionPolicy: policy, toAgentId: agentId, childSessionId: sessionId, runId, traceId, deadlineAt, forwardedUserId: userId };
    const result: A2AResult = {
      callId: runId, runId, childSessionId: sessionId,
      fromAgentId: req.fromAgentId, fromSessionId: req.fromSessionId, toAgentId: agentId, status: 'running', startedAt: Date.now(),
      policy, policyRevision: policyRevision(policy), localPolicyRevision: policyRevision(localPolicy),
    };
    const send: SendEvent = event => onEvent?.({
      ...event, delegatedTo: agentId, delegationCallId: runId, runId, childSessionId: sessionId, traceId,
    });
    let promptDispatched = false;
    let completed = false;
    let paths: string[] = [];
    let remoteArtifacts: DelegationArtifact[] | undefined;
    let artifactEndpoint: string | undefined;
    let closedSession = false;
    try {
      signal.throwIfAborted();
      if (deadlineAt <= Date.now()) throw new StreamFailure('TIMEOUT', 'Delegation deadline has expired');
      if (!isValidSessionId(sessionId)) throw new StreamFailure('INVALID_SESSION', 'Invalid child session ID');
      if (!RUN_ID_PATTERN.test(runId)) throw new StreamFailure('INVALID_RUN', 'Invalid run ID');
      if (req.remoteForwarded && (!agent?.endpoint || agent.remoteOrchestrator)) {
        throw new StreamFailure('TARGET_NOT_LOCAL', `Agent "${agentId}" is not local to the receiving orchestrator`);
      }
      const remoteUrl = agent?.remoteOrchestrator;
      const existing = this.sessionStore?.getByAgent(sessionId, agentId);
      if (existing && isSessionClosed(existing)) {
        closedSession = true;
        throw new StreamFailure('SESSION_CLOSED', 'The delegated session is archived or being deleted');
      }
      if (this.sessionStore && !existing) {
        // Record before dispatch: a failed first remote call must remain discoverable and deletable.
        await this.sessionStore.create({
          sessionId, userId, agentId, mode: 'delegated',
          parentSessionId: req.fromSessionId, parentAgentId: req.parentAgentId ?? req.fromAgentId,
          ...(remoteUrl ? { remoteOrchestrator: remoteUrl } : { agentEndpoint: agent?.endpoint }),
          ...(req.originOrchestrator ? { originOrchestrator: req.originOrchestrator } : {}),
        });
      } else {
        await this.sessionStore?.touch?.(sessionId, agentId);
      }
      await this.sessionStore?.recordRun?.(sessionId, runId, { ...result, userId, traceId, parentRunId: req.parentRunId, deadlineAt });
      send({ type: 'delegation_start', policy, policyRevision: result.policyRevision });
      eventLog.a2a('delegate:start', `${req.fromAgentId} -> ${agentId}`, { session: sessionId, runId, traceId });

      if (remoteUrl || !agent?.endpoint) {
        const urls = remoteUrl ? [remoteUrl] : REMOTE_ORCHESTRATORS;
        if (!urls.length) throw new StreamFailure('TARGET_UNAVAILABLE', `Agent "${agentId}" has no reachable endpoint`);
        let found = false;
        for (const url of urls) {
          signal.throwIfAborted();
          if (!remoteUrl) await this.sessionStore?.setRemoteOrchestrator?.(sessionId, agentId, url);
          const remoteRequest = {
            ...request, toAgentId: agent?.remoteAgentId ?? agentId, remoteForwarded: true,
          };
          const response = await fetchWithHeaderTimeout(`${url}/a2a/call/stream`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json', 'X-A2A-Secret': A2A_SHARED_SECRET,
              'X-A2A-Origin': ORCHESTRATOR_BASE_URL, 'X-Forwarded-User': userId,
            },
            body: JSON.stringify(remoteRequest),
          }, signal, policy.connectTimeoutMs);
          if (response.status === 404 && !remoteUrl) { await response.text(); continue; }
          if (!response.ok) throw new StreamFailure('REMOTE_ERROR', `Remote orchestrator returned HTTP ${response.status}: ${await response.text()}`);
          found = true;
          artifactEndpoint = url;
          let undelivered: string[] | undefined;
          ({ paths, remoteArtifacts, undelivered } = await this.readStream(response.body as Readable | null, result, send, 'delegation_end'));
          if (undelivered?.length) result.undeliveredFiles = undelivered;
          break;
        }
        if (!found) throw new StreamFailure('TARGET_UNAVAILABLE', `Agent "${agentId}" was not found on remote nodes`);
      } else {
        const endpoint = agent.endpoint;
        artifactEndpoint = endpoint;
        const create = await fetchWithHeaderTimeout(`${endpoint}/sessions`, {
          method: 'POST', headers: runnerAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            sessionId, userId, mode: 'delegated',
            parentSessionId: req.fromSessionId, parentAgentId: req.parentAgentId ?? req.fromAgentId,
          }),
        }, signal, policy.connectTimeoutMs);
        if (!create.ok) throw new StreamFailure('SESSION_CREATE_FAILED', `Create session failed: HTTP ${create.status} ${await create.text()}`);
        await create.text();
        signal.throwIfAborted();
        const before = await this.workspaceSnapshot(endpoint, sessionId, signal, policy.connectTimeoutMs);
        promptDispatched = true;
        const response = await fetchWithHeaderTimeout(`${endpoint}/sessions/${sessionId}/prompt/stream`, {
          method: 'POST', headers: runnerAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            message: req.prompt, attachments: req.resolvedAttachments, runId, traceId,
            parentRunId: req.parentRunId, deadlineAt, executionPolicy: policy,
          }),
        }, signal, policy.connectTimeoutMs);
        if (!response.ok) {
          promptDispatched = false;
          throw new StreamFailure(response.status === 409 ? 'TARGET_BUSY' : 'TARGET_ERROR', `Prompt failed: HTTP ${response.status} ${await response.text()}`);
        }
        ({ paths } = await this.readStream(response.body as Readable | null, result, send));
        completed = true;
        const after = before && await this.workspaceSnapshot(endpoint, sessionId, signal, policy.connectTimeoutMs);
        if (before && after) {
          const listed = new Set(paths.map(item => item.replace(/\\/g, '/')));
          const changed = [...after]
            .filter(([file, stamp]) => before.get(file) !== stamp && !listed.has(file)
              && !file.split('/').some(part => part.startsWith('.')))
            .map(([file]) => file)
            .slice(0, 20);
          if (changed.length) result.undeliveredFiles = changed;
        }
      }
      signal.throwIfAborted();
      if (paths.length || remoteArtifacts?.length) {
        if (!this.fileService || !artifactEndpoint) throw new StreamFailure('ARTIFACT_FAILED', 'Artifact storage is unavailable');
        result.artifacts = await receiveArtifacts(this.fileService, request, artifactEndpoint, paths, remoteArtifacts, signal);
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
      if (promptDispatched && !completed && agent?.endpoint && !agent.remoteOrchestrator) {
        const stopped = await this.abortLocal(agent.endpoint, sessionId, runId, result.errorCode, abortTimeoutMs(result.policy ?? policy));
        if (!stopped) result.errorMessage += ' (STOP_UNCONFIRMED: downstream stop could not be confirmed)';
      }
      eventLog.a2a('delegate:error', `${req.fromAgentId} -> ${agentId}: ${result.errorMessage}`, { runId, traceId });
    } finally {
      lifetime.dispose();
      result.finishedAt = Date.now();
      this._setResult(runId, result);
      try {
        if (!closedSession && isValidSessionId(sessionId) && RUN_ID_PATTERN.test(runId)) {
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
      ? { type: 'delegation_end', result: result.result, artifacts: result.artifacts, undeliveredFiles: result.undeliveredFiles }
      : { type: 'delegation_error', code: result.errorCode, message: result.errorMessage });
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
      if (event.type === 'delegation_end' && !parts.length && typeof event.result === 'string') parts.push(event.result);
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

  /**
   * Best-effort listing used to tell the delegator about files the child changed but did not declare as
   * artifacts. The workspace is shared per user and agent, so concurrent runs may add noise; it is a hint only.
   */
  private async workspaceSnapshot(endpoint: string, sessionId: string, signal: AbortSignal, timeoutMs: number): Promise<Map<string, string> | undefined> {
    try {
      const response = await fetchWithHeaderTimeout(`${endpoint}/sessions/${sessionId}/workspace`, {
        headers: runnerAuthHeaders(),
      }, signal, timeoutMs);
      if (!response.ok) { await response.text(); return undefined; }
      const files = await response.json() as Array<{ relativePath?: unknown; size?: unknown; modifiedAt?: unknown }>;
      if (!Array.isArray(files) || files.length > 5000) return undefined;
      return new Map(files
        .filter(file => typeof file.relativePath === 'string')
        .map(file => [String(file.relativePath).replace(/\\/g, '/'), `${file.size}:${file.modifiedAt}`]));
    } catch (error) {
      if (signal.aborted) throw error;
      return undefined;
    }
  }

  private async abortLocal(endpoint: string, sessionId: string, runId: string, reason: string, timeoutMs: number): Promise<boolean> {
    try {
      const response = await fetch(`${endpoint}/sessions/${sessionId}/abort`, {
        method: 'POST', headers: runnerAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ runId, reason }), signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await response.json() as { stopped?: boolean; ok?: boolean };
      if (response.status !== 200 || body.stopped !== true) throw new Error(`HTTP ${response.status}: stop not acknowledged`);
      return true;
    } catch (error) {
      console.warn(`[A2ARouter] STOP_UNCONFIRMED ${sessionId}/${runId}: ${String(error)}`);
      return false;
    }
  }
}
