import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { once } from 'node:events';
import express from 'express';
import { TEST_A2A_SECRET } from './helpers/test-env.mjs';

test('managed A2A contexts persist lifecycle, isolate owners and replay idempotent operations', async t => {
  process.env.A2A_SHARED_SECRET = TEST_A2A_SECRET;
  const { Role, TaskState } = await import('@a2a-js/sdk');
  const { ClientFactory, RestTransportFactory } = await import('@a2a-js/sdk/client');
  const { buildRunnerA2ARouter, buildRunnerA2ACardJson, SESSION_EXTENSION } = await import('../dist/a2a/server.js');
  const { PersistentTaskStore } = await import('../dist/a2a/task-store.js');
  const { SessionJournal } = await import('../dist/a2a/sessions.js');
  const root = path.resolve(`.a2a-session-test-${randomUUID()}`);
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  let creates = 0;
  let prompts = 0;
  let compactions = 0;
  const capabilities = [];
  const controls = [];
  const aborts = [];
  const pendingAborts = new Set();
  let deletionPending = false;
  const active = new Map();
  const burstSize = 3400;
  const app = express();
  app.use(express.json());
  app.post('/sessions', (req, res) => {
    creates++;
    assert.equal(req.body.mode, 'direct');
    assert.equal(req.body.sessionId.startsWith('a2a-managed-'), false);
    assert.match(req.body.userId, /^a2a-/);
    res.json({ status: 'created' });
  });
  app.post('/sessions/:id/prompt/stream', (req, res) => {
    prompts++;
    capabilities.push(req.get('x-delegation-capability'));
    res.setHeader('Content-Type', 'text/event-stream');
    if (req.body.message === 'hello') {
      res.write(Array.from({ length: burstSize }, (_, index) => `data: ${JSON.stringify({ type: 'thinking_delta', delta: String(index) })}\n\n`).join(''));
    }
    res.write(`data: ${JSON.stringify({ type: 'text_delta', delta: 'result' })}\n\n`);
    if (req.body.message === 'wait') active.set(`${req.params.id}:${req.body.runId}`, res);
    else {
      res.write('data: {"type":"done"}\n\n');
      res.end();
    }
  });
  app.post('/sessions/:id/compact/stream', (req, res) => {
    compactions++;
    assert.equal(req.body.customInstructions, 'retain decisions');
    res.setHeader('Content-Type', 'text/event-stream');
    res.write('data: {"type":"compaction_start"}\n\n');
    res.write('data: {"type":"compaction_end"}\n\n');
    res.write('data: {"type":"done"}\n\n');
    res.end();
  });
  for (const action of ['steer', 'follow-up']) {
    app.post(`/sessions/:id/${action}`, (req, res) => {
      controls.push({ action, ...req.body });
      res.json({ ok: true });
    });
  }
  app.post('/sessions/:id/abort', (req, res) => {
    aborts.push({ sessionId: req.params.id, ...req.body });
    const key = `${req.params.id}:${req.body.runId}`;
    if (pendingAborts.has(key)) return res.json({ stopped: false });
    const stream = active.get(key);
    if (stream) {
      stream.write('data: {"type":"done"}\n\n');
      stream.end();
      active.delete(key);
    }
    res.json({ stopped: Boolean(stream) });
  });
  app.delete('/sessions/:id', (_req, res) => res.status(deletionPending ? 409 : 200).json({ ok: !deletionPending }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const agentId = 'managed-test';
  let store;
  let router;
  const restart = async () => {
    store = new PersistentTaskStore(path.join(root, 'tasks'));
    await store.ready;
    router = buildRunnerA2ARouter(store, baseUrl, agentId);
  };
  await restart();
  const { ServerCallContext } = await import('@a2a-js/sdk/server');
  const genericContext = new ServerCallContext({ user: { isAuthenticated: true, userName: 'generic-user' } });
  await store.save({
    id: 'generic-same-context', contextId: 'context-1',
    status: { state: TaskState.TASK_STATE_COMPLETED, timestamp: new Date().toISOString() },
    artifacts: [], history: [], metadata: {},
  }, genericContext);
  app.use('/a2a', (req, res, next) => router(req, res, next));
  const card = buildRunnerA2ACardJson(baseUrl, agentId);
  assert.deepEqual(card.capabilities.extensions.find(item => item.uri === SESSION_EXTENSION).params, {
    profile: 'agent-bot-session-v1', delegatedDeletion: true, observationVersion: 1, baseUrl: `${baseUrl}/a2a/session/v1`, agentId,
  });
  const client = await new ClientFactory({
    transports: [new RestTransportFactory()], preferredTransports: ['HTTP+JSON'],
  }).createFromAgentCard(card);
  const token = (scope, contextId = 'context-1', subject = 'alice', overrides = {}) => {
    const encoded = Buffer.from(JSON.stringify({
      issuer: 'platform', subject, audience: agentId, contextId, scope, expiresAt: Date.now() + 240_000, ...overrides,
    })).toString('base64url');
    return `${encoded}.${createHmac('sha256', TEST_A2A_SECRET).update(encoded).digest('base64url')}`;
  };
  const headers = (scope, contextId, subject, overrides) => ({
    'Content-Type': 'application/json', 'X-A2A-Secret': TEST_A2A_SECRET,
    'X-Agent-Bot-Grant': token(scope, contextId, subject, overrides),
    'X-Forwarded-User': 'ignored-attacker',
  });
  const manage = (method, suffix = '', body, options = {}) => fetch(
    `${baseUrl}/a2a/session/v1/contexts/${options.contextId ?? 'context-1'}${suffix}`, {
      method,
      headers: {
        ...headers(options.scope ?? (method === 'PUT' ? 'create' : method === 'DELETE' ? 'delete' : method === 'POST' ? 'cancel' : 'read'),
          options.contextId, options.subject, options.claims),
        'Idempotency-Key': options.contextId ?? 'context-1', ...options.headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  assert.equal((await manage('PUT', '', { mode: 'direct' }, { headers: { 'X-A2A-Secret': '' } })).status, 401);
  assert.equal((await manage('PUT', '', { mode: 'direct' }, { claims: { expiresAt: Date.now() + 600_000 } })).status, 403);
  assert.equal((await manage('PUT', '', { mode: 'direct' }, { claims: { expiresAt: Date.now() - 1 } })).status, 403);
  assert.equal((await manage('PUT', '', { mode: 'direct' }, { claims: { audience: 'other' } })).status, 403);
  assert.equal((await manage('PUT', '', { mode: 'direct' }, { headers: { 'X-Agent-Bot-Grant': `${token('create')}tampered` } })).status, 403);
  assert.equal((await manage('PUT', '', { mode: 'direct' })).status, 200);
  assert.deepEqual(await (await manage('PUT', '', { mode: 'direct' })).json(), { contextId: 'context-1', status: 'active' });
  assert.equal(creates, 1);
  assert.equal((await manage('GET', '', undefined, { subject: 'bob' })).status, 403);

  const request = (runId, text = 'hello', contextId = 'context-1') => ({
    tenant: '', metadata: {},
    message: {
      messageId: randomUUID(), contextId, taskId: '', role: Role.ROLE_USER,
      parts: [{ content: { $case: 'text', value: text }, metadata: {}, filename: '', mediaType: 'text/plain' }],
      metadata: { [SESSION_EXTENSION]: { operationId: runId, deadlineAt: Date.now() + 60_000, executionPolicy: {} } },
      extensions: [SESSION_EXTENSION], referenceTaskIds: [],
    },
    configuration: { acceptedOutputModes: ['text/plain'], returnImmediately: false },
  });
  const options = (scope = 'send', subject = 'alice', contextId = 'context-1') => ({
    signal: AbortSignal.timeout(5000),
    serviceParameters: { ...headers(scope, contextId, subject), 'X-A2A-Extensions': SESSION_EXTENSION },
  });
  const collect = async (input, config = options()) => {
    const events = [];
    for await (const event of client.sendMessageStream(input, config)) events.push(event);
    return events;
  };
  const input = request('run-one');
  const capabilityOptions = options();
  capabilityOptions.signal = AbortSignal.timeout(15000);
  capabilityOptions.serviceParameters['X-Delegation-Capability'] = 'signed-delegation-capability';
  const [first, duplicate] = await Promise.all([collect(input, capabilityOptions), collect(input, capabilityOptions)]);
  const taskId = first.find(event => event.payload?.$case === 'task').payload.value.id;
  assert.deepEqual(first, duplicate);
  assert.equal(prompts, 1);
  assert.deepEqual(capabilities, ['signed-delegation-capability']);
  const batches = first.flatMap(event => event.payload?.$case === 'statusUpdate' ? event.payload.value.metadata?.[SESSION_EXTENSION]?.events ?? [] : []);
  assert.deepEqual(batches.filter(event => event.type === 'thinking_delta').map(event => event.delta),
    Array.from({ length: burstSize }, (_, index) => String(index)));
  assert.deepEqual(batches.map(event => event.eventSequence), Array.from({ length: burstSize + 2 }, (_, index) => index));
  assert.ok(first.length < 160, `Expected the burst to be batched; received ${first.length} SDK events`);
  const rawManaged = request('managed-raw');
  rawManaged.message.parts = [{ content: { $case: 'raw', value: Buffer.from('not a shared ref') }, mediaType: 'text/plain', filename: 'sample.txt' }];
  await assert.rejects(collect(rawManaged), /400|A2A_INPUT_UNSUPPORTED/);
  assert.equal(prompts, 1, 'standard file input does not widen managed direct prompt admission');
  assert.ok(first.some(event => event.payload?.$case === 'statusUpdate'
    && event.payload.value.metadata?.[SESSION_EXTENSION]?.events?.[0]?.eventSequence === 0));
  assert.deepEqual(await collect({ ...input, message: { ...input.message, messageId: randomUUID() } }), first);
  assert.equal(prompts, 1);
  await assert.rejects(collect({ ...input, message: { ...input.message, parts: [{ ...input.message.parts[0], content: { $case: 'text', value: 'changed' } }] } }), /409|CONFLICT/);
  await assert.rejects(collect(input, options('send', 'bob')), /403|OWNER/);
  await assert.rejects(collect(input, options('read')), /403|INVALID/);
  await assert.rejects(collect({ ...input, message: { ...input.message, metadata: {} } }), /400|INVALID/);
  assert.equal((await manage('PUT', '', { mode: 'direct' }, { contextId: 'other-context' })).status, 200);
  await assert.rejects(collect(input, options('send', 'alice', 'other-context')), /403|MISMATCH/);
  const task = await client.getTask({ id: taskId, tenant: '' }, options('read'));
  assert.equal(task.id, taskId);
  await assert.rejects(client.getTask({ id: taskId, tenant: '' }, options('read', 'bob')), /403|OWNER/);
  await assert.rejects(client.getTask({ id: taskId, tenant: '' }, options('read', 'alice', 'other-context')), /404|not found|NOT_FOUND/i);
  const { grantIdentity } = await import('../dist/a2a/sessions.js');
  const { managedOwnerId } = await import('../dist/a2a/server.js');
  const { createHash } = await import('node:crypto');
  assert.equal(managedOwnerId('https://owner.example', 'alice'),
    `a2a-${createHash('sha256').update('https://owner.example\0alice').digest('base64url')}`);
  await assert.rejects(client.getTask({ id: taskId, tenant: '' }, {
    serviceParameters: { 'X-A2A-Secret': TEST_A2A_SECRET, 'X-Forwarded-User': grantIdentity({
      issuer: 'platform', subject: 'alice', contextId: 'context-1',
    }) },
  }), /404|not found|NOT_FOUND/i);
  assert.deepEqual(await (await manage('GET', '/operations/run-one')).json(), { taskId, status: 'completed' });
  await store.flush();
  await restart();
  assert.deepEqual(await collect(input), first);
  assert.equal(prompts, 1);
  const replay = [];
  for await (const event of client.resubscribeTask({ id: taskId, tenant: '' }, options('read'))) replay.push(event);
  assert.deepEqual(replay, first);

  const slowInput = request('run-slow', 'wait');
  const slowResult = collect(slowInput);
  while (!active.has('context-1:run-slow')) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await manage('POST', '/steer', { runId: 'run-slow', message: 'adjust' }, { scope: 'send' })).status, 200);
  assert.equal((await manage('POST', '/follow-up', { runId: 'run-slow', message: 'next' }, { scope: 'send' })).status, 200);
  assert.deepEqual(controls, [
    { action: 'steer', runId: 'run-slow', message: 'adjust' },
    { action: 'follow-up', runId: 'run-slow', message: 'next' },
  ]);
  assert.equal((await manage('POST', '/cancel', { runId: 'run-slow' }, { subject: 'bob' })).status, 403);
  assert.equal((await manage('POST', '/cancel', { runId: 'run-slow' })).status, 200);
  const canceled = await slowResult;
  assert.equal(canceled.filter(event => event.payload?.$case === 'statusUpdate').at(-1).payload.value.status.state, TaskState.TASK_STATE_CANCELED);
  assert.equal((await manage('POST', '/cancel', { runId: 'run-slow' })).status, 200);
  assert.deepEqual(aborts, [{ sessionId: 'context-1', runId: 'run-slow', reason: 'a2a_cancel' }]);

  assert.equal((await manage('PUT', '', { mode: 'direct' }, { contextId: 'bob-context', subject: 'bob' })).status, 200);
  const aliceRun = collect(request('shared-run', 'wait'));
  const bobRun = collect(request('shared-run', 'wait', 'bob-context'), options('send', 'bob', 'bob-context'));
  while (!active.has('context-1:shared-run') || !active.has('bob-context:shared-run')) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal((await manage('POST', '/cancel', { runId: 'shared-run' })).status, 200);
  await aliceRun;
  assert.equal(active.has('context-1:shared-run'), false);
  assert.equal(active.has('bob-context:shared-run'), true);
  assert.equal((await (await manage('GET', '/operations/shared-run', undefined, { contextId: 'bob-context', subject: 'bob' })).json()).status, 'running');
  assert.equal((await manage('POST', '/cancel', { runId: 'shared-run' }, { contextId: 'bob-context', subject: 'bob' })).status, 200);
  await bobRun;
  assert.deepEqual(aborts.slice(1), [
    { sessionId: 'context-1', runId: 'shared-run', reason: 'a2a_cancel' },
    { sessionId: 'bob-context', runId: 'shared-run', reason: 'a2a_cancel' },
  ]);
  const unconfirmedRun = collect(request('unconfirmed-run', 'wait'));
  while (!active.has('context-1:unconfirmed-run')) await new Promise(resolve => setTimeout(resolve, 10));
  pendingAborts.add('context-1:unconfirmed-run');
  assert.equal((await manage('POST', '/cancel', { runId: 'unconfirmed-run' })).status, 202);
  await unconfirmedRun;
  assert.equal((await manage('POST', '/cancel', { runId: 'unconfirmed-run' })).status, 202);
  assert.equal(active.has('context-1:unconfirmed-run'), true);
  pendingAborts.delete('context-1:unconfirmed-run');
  assert.equal((await manage('POST', '/cancel', { runId: 'unconfirmed-run' })).status, 200);
  const confirmedAbortCount = aborts.length;
  await store.flush();
  await restart();
  assert.equal((await manage('POST', '/cancel', { runId: 'unconfirmed-run' })).status, 200);
  assert.equal(aborts.length, confirmedAbortCount);
  const compact = request('compact-one', '');
  Object.assign(compact.message.metadata[SESSION_EXTENSION], { kind: 'compaction', customInstructions: 'retain decisions' });
  const compactEvents = await collect(compact);
  assert.deepEqual(await collect(compact), compactEvents);
  assert.equal(compactions, 1);
  assert.ok(compactEvents.some(event => event.payload?.$case === 'statusUpdate'
    && event.payload.value.metadata?.[SESSION_EXTENSION]?.events?.[0]?.type === 'compaction_end'));

  deletionPending = true;
  assert.equal((await manage('DELETE')).status, 202);
  assert.equal((await manage('PUT', '', { mode: 'direct' })).status, 409);
  await assert.rejects(collect(input), /409|ACTIVE/);
  assert.equal((await manage('POST', '/steer', { runId: 'run-one', message: 'update' }, { scope: 'send' })).status, 409);
  deletionPending = false;
  assert.deepEqual(await (await manage('DELETE')).json(), { contextId: 'context-1', status: 'deleted' });
  assert.equal((await manage('DELETE')).status, 200);
  await restart();
  assert.equal((await manage('PUT', '', { mode: 'direct' })).status, 409);
  assert.deepEqual(await (await manage('GET')).json(), { contextId: 'context-1', status: 'deleted' });
  assert.equal((await store.load('generic-same-context', genericContext)).id, 'generic-same-context');

  assert.equal((await manage('DELETE', '', undefined, { contextId: 'never-created' })).status, 200);
  assert.equal((await manage('PUT', '', { mode: 'direct' }, { contextId: 'never-created' })).status, 409);
  assert.equal((await manage('PUT', '', { mode: 'direct' }, { contextId: 'unknown-outcome' })).status, 200);
  const journal = new SessionJournal(path.join(root, 'contexts'));
  await journal.transaction('unknown-outcome', async managed => {
    const pending = request('reserved', 'hello', 'unknown-outcome');
    const { SendMessageRequest } = await import('@a2a-js/sdk');
    const { inputFingerprint } = await import('../dist/a2a/session-handler.js');
    managed.operations.reserved = {
      runId: 'reserved', fingerprint: inputFingerprint(SendMessageRequest.fromJSON(pending)), status: 'running', events: [],
    };
    await journal.save(managed);
    await restart();
    await assert.rejects(collect(pending, options('send', 'alice', 'unknown-outcome')), /OUTCOME_UNKNOWN|409/);
  });
  assert.equal(prompts, 5);
});
