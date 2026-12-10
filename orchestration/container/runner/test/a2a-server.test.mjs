import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import express from 'express';
import { TEST_A2A_SECRET } from './helpers/test-env.mjs';

test('Runner A2A Server owns delegated Tasks and refuses a second delegation hop', async t => {
  process.env.A2A_SHARED_SECRET = TEST_A2A_SECRET;
  process.env.AGENT_ID = 'runner-test-agent';
  const { Role, TaskState } = await import('@a2a-js/sdk');
  const { ClientFactory, DefaultAgentCardResolver, RestTransportFactory, withA2AExtensions } =
    await import('@a2a-js/sdk/client');
  const { buildRunnerA2ACardJson, buildRunnerA2ARouter, DELEGATION_EXTENSION, DELEGATION_EVENTS_EXTENSION } =
    await import('../dist/a2a/server.js');
  const { PersistentTaskStore } = await import('../dist/a2a/task-store.js');
  const { runnerAuth } = await import('../dist/middleware/runner-auth.middleware.js');
  const temp = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');

  const taskRoot = await temp.mkdtemp(path.join(os.tmpdir(), 'runner-a2a-task-'));
  t.after(() => temp.rm(taskRoot, { recursive: true, force: true }));
  const store = new PersistentTaskStore(taskRoot);
  await store.ready;
  const cardMetadata = {
    name: 'Research Specialist',
    description: 'Finds and summarizes technical references.',
    a2a: {
      version: '2.4.0',
      skills: [{
        id: 'reference-search',
        name: 'Reference Search',
        description: 'Finds technical references from supplied questions.',
        inputModes: ['text/plain'],
        outputModes: ['text/plain'],
      }],
    },
  };

  const app = express();
  app.use(runnerAuth);
  app.use(express.json());
  const createdSessions = [];
  app.post('/sessions', (req, res) => {
    createdSessions.push(req.body);
    res.json({ sessionId: req.body.sessionId, status: 'created' });
  });
  app.post('/sessions/:sessionId/prompt/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    const result = req.body.message === 'do the task' ? 'runner result' : `A2A response: ${req.body.message}`;
    res.write(`data: ${JSON.stringify({ type: 'text_delta', delta: result })}\n\n`);
    res.write(`data: ${JSON.stringify({
      type: 'tool_end',
      toolName: 'delegate_status',
      isError: false,
      details: { delegateStatus: { status: 'success', artifacts: ['result.txt'] } },
    })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'done', usage: { inputTokens: 7, outputTokens: 3 } })}\n\n`);
    res.end();
  });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  app.get('/.well-known/agent-card.json', (_req, res) => res.json(buildRunnerA2ACardJson(baseUrl, 'runner-test-agent', cardMetadata)));
  const a2aRouter = buildRunnerA2ARouter(store, baseUrl, 'runner-test-agent', cardMetadata);
  app.use('/a2a', a2aRouter);
  t.after(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  }));

  const card = await new DefaultAgentCardResolver().resolve(baseUrl);
  assert.equal(card.name, 'Research Specialist');
  assert.equal(card.supportedInterfaces[0].url, `${baseUrl}/a2a/protocol`);
  assert.equal(card.version, '2.4.0');
  assert.deepEqual(card.skills.map(skill => skill.id), ['reference-search']);
  assert.equal(card.capabilities.extensions.find(extension => extension.uri === DELEGATION_EXTENSION).required, false);
  const descriptiveCard = buildRunnerA2ACardJson(baseUrl, 'runner-test-agent', {
    name: 'Research Specialist',
    description: 'Finds and summarizes technical references.',
  });
  assert.equal(descriptiveCard.name, 'Research Specialist');
  assert.equal(descriptiveCard.description, 'Finds and summarizes technical references.');
  assert.equal(descriptiveCard.skills[0].description, 'Finds and summarizes technical references.');
  const configuredCard = buildRunnerA2ACardJson(baseUrl, 'runner-test-agent', {
    name: 'Research Specialist',
    description: 'Finds and summarizes technical references.',
    a2a: {
      version: '2.4.0',
      provider: { organization: 'Example Research', url: 'https://research.example' },
      skills: [{
        id: 'reference-search',
        name: 'Reference Search',
        description: 'Finds technical references from supplied questions.',
        tags: ['research', 'references'],
        examples: ['Find references about A2A interoperability.'],
        inputModes: ['text/plain'],
        outputModes: ['text/plain'],
      }, {
        id: 'summary',
        name: 'Summarization',
        description: 'Summarizes supplied technical references.',
      }],
    },
  });
  assert.equal(configuredCard.version, '2.4.0');
  assert.deepEqual(configuredCard.provider, { organization: 'Example Research', url: 'https://research.example' });
  assert.deepEqual(configuredCard.skills.map(skill => skill.id), ['reference-search', 'summary']);
  assert.deepEqual(configuredCard.skills[0].tags, ['research', 'references']);
  assert.deepEqual(configuredCard.skills[0].inputModes, ['text/plain']);
  assert.deepEqual(configuredCard.skills[1].inputModes, descriptiveCard.defaultInputModes);
  assert.ok(descriptiveCard.defaultInputModes.includes('application/pdf'));
  assert.deepEqual(card.defaultInputModes, ['text/plain'], 'a text-only skill must not advertise file modes it does not accept');
  assert.deepEqual(configuredCard.skills[1].securityRequirements, [{ schemes: { runnerService: {} } }]);
  const client = await new ClientFactory({
    transports: [new RestTransportFactory()],
    preferredTransports: ['HTTP+JSON'],
  }).createFromAgentCard(card);

  const send = async (depth, taskId) => {
    const serviceParameters = { 'X-A2A-Secret': TEST_A2A_SECRET, 'X-Forwarded-User': 'user-1' };
    withA2AExtensions(DELEGATION_EXTENSION, DELEGATION_EVENTS_EXTENSION)(serviceParameters);
    const stream = client.sendMessageStream({
      tenant: '',
      metadata: {},
      message: {
        messageId: `message-${taskId}`,
        contextId: 'parent~cnVubmVyLXRlc3QtYWdlbnQ',
        taskId: '',
        role: Role.ROLE_USER,
        parts: [{
          content: { $case: 'text', value: 'do the task' },
          metadata: {},
          filename: '',
          mediaType: 'text/plain',
        }],
        metadata: {
          [DELEGATION_EXTENSION]: {
            fromAgentId: 'main',
            fromSessionId: 'parent',
            childSessionId: 'parent~cnVubmVyLXRlc3QtYWdlbnQ',
            toAgentId: 'runner-test-agent',
            prompt: 'do the task',
            forwardedUserId: 'user-1',
            depth,
          },
        },
        extensions: [DELEGATION_EXTENSION],
        referenceTaskIds: [],
      },
      configuration: {
        acceptedOutputModes: ['text/plain'],
        taskPushNotificationConfig: undefined,
        returnImmediately: false,
      },
    }, { signal: AbortSignal.timeout(3000), serviceParameters });
    const events = [];
    for await (const event of stream) events.push(event);
    return events;
  };

  const completed = await send(1, 'first');
  assert.equal(createdSessions.length, 1);
  assert.equal(createdSessions[0].mode, 'delegated');
  assert.equal(createdSessions[0].sessionId, 'parent~cnVubmVyLXRlc3QtYWdlbnQ');
  const finalStatus = completed.filter(item => item.payload?.$case === 'statusUpdate').at(-1).payload.value;
  assert.equal(finalStatus.status.state, TaskState.TASK_STATE_COMPLETED);
  const taskEvents = completed
    .filter(item => item.payload?.$case === 'statusUpdate')
    .flatMap(item => item.payload.value.metadata?.[DELEGATION_EVENTS_EXTENSION] ?? []);
  assert.ok(taskEvents.some(event => event.type === 'text_delta'));
  assert.ok(taskEvents.some(event => event.type === 'delegation_end'));

  const rejected = await send(0, 'second');
  const rejectedStatus = rejected.filter(item => item.payload?.$case === 'statusUpdate').at(-1).payload.value;
  assert.equal(rejectedStatus.status.state, TaskState.TASK_STATE_FAILED);
  assert.match(rejectedStatus.status.message.parts[0].content.value, /DELEGATION_INVALID/);
  assert.equal(createdSessions.length, 1);

  const sendStandard = async (contextId, text, userId = 'user-1', tenant = '') => {
    const stream = client.sendMessageStream({
      tenant,
      metadata: {},
      message: {
        messageId: `message-${contextId}-${text}`,
        contextId,
        taskId: '',
        role: Role.ROLE_USER,
        parts: [{
          content: { $case: 'text', value: text },
          metadata: {},
          filename: '',
          mediaType: 'text/plain',
        }],
        metadata: {},
        extensions: [],
        referenceTaskIds: [],
      },
      configuration: {
        acceptedOutputModes: ['text/plain'],
        taskPushNotificationConfig: undefined,
        returnImmediately: false,
      },
    }, {
      signal: AbortSignal.timeout(3000),
      serviceParameters: { 'X-A2A-Secret': TEST_A2A_SECRET, 'X-Forwarded-User': userId },
    });
    const events = [];
    for await (const event of stream) events.push(event);
    return events;
  };

  const standardFirst = await sendStandard('external-context', 'hello');
  const standardFinalStatus = standardFirst.filter(item => item.payload?.$case === 'statusUpdate').at(-1).payload.value;
  assert.equal(standardFinalStatus.status.state, TaskState.TASK_STATE_COMPLETED);
  const firstArtifactText = standardFirst
    .filter(item => item.payload?.$case === 'artifactUpdate')
    .flatMap(item => item.payload.value.artifact.parts)
    .map(part => part.content?.$case === 'text' ? part.content.value : '')
    .join('');
  assert.equal(firstArtifactText, 'A2A response: hello');
  assert.equal(createdSessions[1].mode, 'a2a');

  await sendStandard('external-context', 'follow up');
  await sendStandard('external-context', 'hello', 'user-2');
  await sendStandard('external-context', 'hello', 'user-1', 'tenant-2');
  assert.equal(createdSessions[1].sessionId, createdSessions[2].sessionId, 'same owner and context must resume the same Session');
  assert.notEqual(createdSessions[1].sessionId, createdSessions[3].sessionId, 'different owners must not share a Session');
  assert.notEqual(createdSessions[1].sessionId, createdSessions[4].sessionId, 'different tenants must not share a Session');
  assert.ok(createdSessions.every(session => session.mode !== 'direct'), 'standard A2A contexts must not enable direct-session delegation');

  const taskId = completed.find(item => item.payload?.$case === 'task')?.payload.value.id;
  assert.ok(taskId);
  const taskContext = { tenant: '', user: { isAuthenticated: true, userName: 'user-1' } };
  assert.ok(await store.load(taskId, taskContext));
  await a2aRouter.cleanupSession('parent~cnVubmVyLXRlc3QtYWdlbnQ');
  assert.equal(await store.load(taskId, taskContext), undefined);
});
