import { DefaultRequestHandler, type ServerCallContext } from '@a2a-js/sdk/server';
import { TaskState, type SendMessageRequest, type StreamResponse, type Message, type Task, type SubscribeToTaskRequest } from '@a2a-js/sdk';
import {
  SESSION_EXTENSION, SessionError, SessionJournal, canonical, digest,
  type SessionGrant, type Operation,
} from './sessions.js';

export interface SessionPrincipal {
  grant?: SessionGrant;
}
export interface SessionEnvelope {
  operationId: string;
  deadlineAt: number;
  executionPolicy: Record<string, unknown>;
  kind?: 'prompt' | 'compaction';
  customInstructions?: string;
}
export function sessionEnvelope(message: Message): SessionEnvelope {
  const envelope = message.metadata?.[SESSION_EXTENSION] as SessionEnvelope | undefined;
  if (!envelope || typeof envelope.operationId !== 'string'
    || !/^[A-Za-z0-9._~-]{1,200}$/.test(envelope.operationId)
    || Object.prototype.hasOwnProperty.call(Object.prototype, envelope.operationId)
    || !Number.isFinite(envelope.deadlineAt)
    || !envelope.executionPolicy || typeof envelope.executionPolicy !== 'object'
    || Array.isArray(envelope.executionPolicy)) {
    throw new SessionError(400, 'SESSION_ENVELOPE_INVALID');
  }
  if ((envelope.kind !== undefined && envelope.kind !== 'prompt' && envelope.kind !== 'compaction')
    || (envelope.customInstructions !== undefined && typeof envelope.customInstructions !== 'string')) {
    throw new SessionError(400, 'SESSION_ENVELOPE_INVALID');
  }
  return envelope;
}
export function inputFingerprint(params: SendMessageRequest): string {
  // Message IDs are transport identifiers, not operation input.
  return digest(canonical({ ...params, message: { ...params.message, messageId: '' } }));
}

export class SessionRequestHandler extends DefaultRequestHandler {
  journal!: SessionJournal;
  private readonly pumps = new Map<string, Promise<void>>();
  private readonly pendingStarts = new Set<string>();

  override async *sendMessageStream(params: SendMessageRequest, context: ServerCallContext): AsyncGenerator<StreamResponse> {
    const grant = (context.user as SessionPrincipal | undefined)?.grant;
    if (!grant) { yield* super.sendMessageStream(params, context); return; }
    if (!params.message || grant.scope !== 'send' || params.message.contextId !== grant.contextId) {
      throw new SessionError(403, 'SESSION_CONTEXT_MISMATCH');
    }
    const operation = await this.prepare(params, grant);
    const key = `${grant.contextId}\0${operation.runId}`;
    await this.journal.transaction(grant.contextId, async existing => {
      const managed = this.journal.owned(existing, grant);
      if (managed.status !== 'active') throw new SessionError(409, 'SESSION_CONTEXT_NOT_ACTIVE');
      if (this.pendingStarts.delete(key)) {
        // Start independently of the HTTP reader: disconnects must not abandon the journal.
        const pump = this.pump(params, context, grant, operation);
        this.pumps.set(key, pump);
        void pump.finally(() => this.pumps.delete(key));
      }
    });
    yield* this.replay(operation, grant.contextId);
  }

  async prepare(params: SendMessageRequest, grant: SessionGrant): Promise<Operation> {
    if (!params.message || params.message.contextId !== grant.contextId) throw new SessionError(403, 'SESSION_CONTEXT_MISMATCH');
    const envelope = sessionEnvelope(params.message);
    const fingerprint = inputFingerprint(params);
    const key = `${grant.contextId}\0${envelope.operationId}`;
    return this.journal.transaction(grant.contextId, async existing => {
      const managed = this.journal.owned(existing, grant);
      if (managed.status !== 'active') throw new SessionError(409, 'SESSION_CONTEXT_NOT_ACTIVE');
      const previous = managed.operations[envelope.operationId];
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new SessionError(409, 'SESSION_OPERATION_CONFLICT');
        return previous;
      }
      if (envelope.deadlineAt <= Date.now()) throw new SessionError(400, 'SESSION_DEADLINE_EXPIRED');
      if (params.message?.taskId) throw new SessionError(400, 'SESSION_TASK_ID_NOT_ALLOWED');
      const reserved: Operation = {
        runId: envelope.operationId, fingerprint, status: 'running', events: [],
      };
      managed.operations[envelope.operationId] = reserved;
      try { await this.journal.save(managed); }
      catch (error) {
        reserved.status = 'outcome_unknown';
        reserved.error = 'A2A_OUTCOME_UNKNOWN: operation reservation could not be confirmed durable';
        throw error;
      }
      this.pendingStarts.add(key);
      return reserved;
    });
  }

  override async sendMessage(params: SendMessageRequest, context: ServerCallContext): Promise<Message | Task> {
    if (!(context.user as SessionPrincipal | undefined)?.grant) return super.sendMessage(params, context);
    let taskId: string | undefined;
    for await (const event of this.sendMessageStream(params, context)) {
      if (event.payload?.$case === 'task') taskId = event.payload.value.id;
    }
    if (!taskId) throw new SessionError(409, 'A2A_OUTCOME_UNKNOWN');
    return this.getTask({ id: taskId, tenant: params.tenant }, context);
  }

  override async *resubscribe(params: SubscribeToTaskRequest, context: ServerCallContext): AsyncGenerator<StreamResponse> {
    const grant = (context.user as SessionPrincipal | undefined)?.grant;
    if (!grant) { yield* super.resubscribe(params, context); return; }
    const operation = await this.journal.transaction(grant.contextId, async existing => {
      const managed = this.journal.owned(existing, grant);
      if (managed.status !== 'active') throw new SessionError(409, 'SESSION_CONTEXT_NOT_ACTIVE');
      const found = Object.values(managed.operations).find(operation => operation.taskId === params.id);
      if (!found) throw new SessionError(404, 'SESSION_OPERATION_NOT_FOUND');
      return found;
    });
    yield* this.replay(operation, grant.contextId);
  }

  private async *replay(operation: Operation, contextId: string): AsyncGenerator<StreamResponse> {
    let offset = 0;
    while (true) {
      const snapshot = await this.journal.transaction(contextId, async () => ({
        events: structuredClone(operation.events.slice(offset)), status: operation.status, error: operation.error,
      }));
      for (const event of snapshot.events) { offset++; yield event; }
      if (snapshot.status !== 'running') {
        if (snapshot.error) throw new SessionError(409, snapshot.error);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }

  private async pump(params: SendMessageRequest, context: ServerCallContext, grant: SessionGrant, operation: Operation): Promise<void> {
    try {
      for await (const event of super.sendMessageStream(params, context)) {
        await this.journal.transaction(grant.contextId, async existing => {
          const managed = this.journal.owned(existing, grant);
          const previousTaskId = operation.taskId;
          if (event.payload?.$case === 'task') operation.taskId = event.payload.value.id;
          operation.events.push(structuredClone(event));
          try { await this.journal.save(managed); }
          catch (error) {
            operation.events.pop();
            operation.taskId = previousTaskId;
            throw error;
          }
        });
      }
      await this.journal.transaction(grant.contextId, async existing => {
        const managed = this.journal.owned(existing, grant);
        const final = [...operation.events].reverse().find(event => event.payload?.$case === 'statusUpdate');
        const state = final?.payload?.$case === 'statusUpdate' ? final.payload.value.status?.state : undefined;
        operation.status = state === TaskState.TASK_STATE_CANCELED ? 'canceled'
          : state === TaskState.TASK_STATE_FAILED ? 'failed' : 'completed';
        await this.journal.save(managed);
      });
    } catch (error) {
      operation.status = 'outcome_unknown';
      operation.error = `A2A_OUTCOME_UNKNOWN: ${String(error)}`;
      await this.journal.transaction(grant.contextId, async existing => {
        await this.journal.save(this.journal.owned(existing, grant));
      }).catch(() => undefined);
    }
  }

  async settleContext(contextId: string): Promise<void> {
    await Promise.all([...this.pumps].filter(([key]) => key.startsWith(`${contextId}\0`)).map(([, pump]) => pump));
  }
}
