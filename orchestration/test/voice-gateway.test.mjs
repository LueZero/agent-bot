import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { VoiceGateway } from '../src/voice/voice-gateway.ts';

async function setup(t, options = {}) {
  const serviceServer = createServer();
  const service = new WebSocketServer({ server: serviceServer });
  let upstream;
  const received = [];
  service.on('connection', (socket, req) => {
    upstream = socket;
    assert.equal(req.headers.authorization, `Bearer ${'s'.repeat(32)}`);
    socket.send(JSON.stringify({
      type: 'ready', displayName: 'Test', dataLocation: 'external', toolsAvailable: options.toolsAvailable === true,
      ...(options.toolMode ? { toolMode: options.toolMode } : {}),
    }));
    socket.on('message', data => {
      const event = JSON.parse(data.toString());
      received.push(event);
      if (event.type === 'start') socket.send(JSON.stringify({ type: 'recording' }));
      if (event.type === 'end') {
        socket.send(JSON.stringify({ type: 'waiting', outputId: 'output' }));
        socket.send(JSON.stringify({ type: 'audio', outputId: 'output', audio: 'AAE=' }));
        socket.send(JSON.stringify({ type: 'done', outputId: 'output' }));
      }
    });
  });
  serviceServer.listen(0, '127.0.0.1');
  await once(serviceServer, 'listening');
  const session = { sessionId: 'session', agentId: 'main', userId: 'alice', mode: 'direct', status: 'active' };
  const store = { getByAgent: (id, agent) => id === session.sessionId && agent === session.agentId ? session : undefined };
  const gateway = new VoiceGateway(store, {
    VOICE_SERVICE_URL: `ws://127.0.0.1:${serviceServer.address().port}/voice`,
    VOICE_SERVICE_SECRET: 's'.repeat(32),
    VOICE_ALLOWED_ORIGINS: 'https://example.invalid',
    VOICE_AGENT_TOOL_ENABLED: options.agentEnabled ? 'true' : 'false',
  }, options.executeAgent);
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (!req.headers.authorization) return res.sendStatus(401);
    req.auth = { userId: req.headers.authorization, roles: ['user'] };
    next();
  });
  app.use('/api/voice', gateway.router());
  const server = createServer(app);
  server.on('upgrade', (req, socket, head) => gateway.upgrade(req, socket, head));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const ticket = (user, body = { sessionId: 'session', agentId: 'main' }) =>
    fetch(`${base}/api/voice/tickets`, {
      method: 'POST', headers: { Authorization: user, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const connect = (origin = 'https://example.invalid', suffix = '') => {
    const socket = new WebSocket(base.replace('http:', 'ws:') + '/api/voice/ws' + suffix, { origin });
    socket.on('error', () => {});
    return socket;
  };
  t.after(async () => {
    gateway.close();
    for (const socket of service.clients) socket.terminate();
    service.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    serviceServer.closeAllConnections();
    await new Promise(resolve => serviceServer.close(resolve));
  });
  return { ticket, connect, session, received, upstream: () => upstream };
}

test('voice ticket is limited to the owned writable Session and is single-use', async t => {
  const { ticket, connect, session, received, upstream } = await setup(t);
  assert.equal((await ticket('bob')).status, 404);
  assert.equal((await ticket('alice', { sessionId: 'session', agentId: 'main', userId: 'bob' })).status, 400);
  session.mode = 'delegated';
  assert.equal((await ticket('alice')).status, 404);
  session.mode = 'direct';
  const response = await ticket('alice');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { ticket: token } = await response.json();
  const client = connect();
  await once(client, 'open');
  client.send(JSON.stringify({ type: 'authenticate', ticket: token }));
  const [data] = await once(client, 'message');
  assert.deepEqual(JSON.parse(data.toString()), { type: 'ready', displayName: 'Test', dataLocation: 'external', toolsAvailable: false });
  assert.ok(upstream());
  assert.equal((await ticket('alice')).status, 409);
  client.send(JSON.stringify({ type: 'start' }));
  const [recording] = await once(client, 'message');
  assert.equal(JSON.parse(recording.toString()).type, 'recording');
  const output = [];
  client.on('message', data => output.push(JSON.parse(data.toString())));
  client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
  client.send(JSON.stringify({ type: 'end' }));
  const deadline = Date.now() + 3000;
  while (!output.some(event => event.type === 'done') && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(output.map(event => event.type), ['waiting', 'audio', 'done']);
  assert.equal(received.find(event => event.type === 'audio').audio, 'AAE=');

  const replay = connect();
  await once(replay, 'open');
  replay.send(JSON.stringify({ type: 'authenticate', ticket: token }));
  const [code] = await once(replay, 'close');
  assert.equal(code, 4401);

  session.status = 'deleting';
  client.send(JSON.stringify({ type: 'start' }));
  const [revoked] = await once(client, 'close');
  assert.equal(revoked, 4403);
});

test('voice WebSocket rejects unapproved origins and authentication in the URL', async t => {
  const { ticket, connect } = await setup(t);
  assert.equal((await ticket('alice')).status, 200);
  const denied = connect('https://other.invalid');
  const status = await new Promise(resolve => {
    denied.on('unexpected-response', (_request, response) => {
      resolve(response.statusCode);
      denied.terminate();
    });
  });
  assert.equal(status, 403);
  const query = connect('https://example.invalid', '?ticket=not-allowed');
  const queryStatus = await new Promise(resolve => {
    query.on('unexpected-response', (_request, response) => {
      resolve(response.statusCode);
      query.terminate();
    });
  });
  assert.equal(queryStatus, 403);
});

test('invalid partial voice configuration fails explicitly', () => {
  assert.throws(() => new VoiceGateway({}, { VOICE_SERVICE_URL: 'ws://127.0.0.1:1234/voice' }), /must all be configured/);
  assert.throws(() => new VoiceGateway({}, { VOICE_A2A_ENABLED: 'true' }), /Unsupported removed configuration.*VOICE_A2A_ENABLED/);
  assert.throws(() => new VoiceGateway({}, {
    VOICE_SERVICE_URL: 'ws://example.invalid/voice', VOICE_SERVICE_SECRET: 's'.repeat(32),
    VOICE_ALLOWED_ORIGINS: 'https://example.invalid',
  }), /must use wss/);
});

test('voice tool uses the authenticated session and returns the original call id', async t => {
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  let receivedBinding;
  const { ticket, connect, upstream, received } = await setup(t, {
    toolsAvailable: true, agentEnabled: true,
    executeAgent: async (binding, message) => {
      receivedBinding = { binding, message };
      await blocked;
      return { runId: 'run-1', text: 'verified result' };
    },
  });
  const token = (await (await ticket('alice')).json()).ticket;
  const client = connect();
  await once(client, 'open');
  client.send(JSON.stringify({ type: 'authenticate', ticket: token }));
  await once(client, 'message');
  upstream().send(JSON.stringify({ type: 'tool_call', callId: 'call-1', message: 'check' }));
  const [started] = await once(client, 'message');
  assert.deepEqual(JSON.parse(started.toString()), { type: 'tool_status', status: 'running' });
  assert.deepEqual(receivedBinding, { binding: { userId: 'alice', sessionId: 'session', agentId: 'main' }, message: 'check' });
  upstream().send(JSON.stringify({ type: 'tool_call', callId: 'call-1', message: 'check' }));
  release();
  const [done] = await once(client, 'message');
  assert.deepEqual(JSON.parse(done.toString()), { type: 'tool_status', status: 'done' });
  const deadline = Date.now() + 2000;
  while (!received.some(event => event.type === 'tool_result') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  const results = received.filter(event => event.type === 'tool_result');
  assert.equal(results.length, 1);
  assert.equal(results[0].callId, 'call-1');
  assert.deepEqual(JSON.parse(results[0].output), { status: 'completed', result: 'verified result' });
  client.close();
});

test('selected voice tool reuses the authenticated chat on subsequent turns', async t => {
  const executions = [];
  const { ticket, connect, upstream, received } = await setup(t, {
    toolsAvailable: true, agentEnabled: true,
    executeAgent: async (binding, message) => {
      executions.push({ binding, message });
      return { runId: `run-${executions.length}`, text: `result-${executions.length}` };
    },
  });
  const token = (await (await ticket('alice')).json()).ticket;
  const client = connect();
  await once(client, 'open');
  client.send(JSON.stringify({ type: 'authenticate', ticket: token }));
  await once(client, 'message');
  for (const [index, message] of ['first', 'follow-up'].entries()) {
    upstream().send(JSON.stringify({ type: 'tool_call', callId: `call-${index}`, message }));
    const deadline = Date.now() + 3000;
    while (!received.some(event => event.type === 'tool_result' && event.callId === `call-${index}`)) {
      if (Date.now() > deadline) throw Error('Missing selected agent result');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  assert.deepEqual(executions, [
    { binding: { userId: 'alice', sessionId: 'session', agentId: 'main' }, message: 'first' },
    { binding: { userId: 'alice', sessionId: 'session', agentId: 'main' }, message: 'follow-up' },
  ]);
  assert.equal(received.filter(event => event.type === 'tool_result').length, 2);
  client.close();
});

test('selected voice tool reports a busy chat without starting another run', async t => {
  const { StreamFailure } = await import('../src/utils/sse.ts');
  const { ticket, connect, upstream, received } = await setup(t, {
    toolsAvailable: true, agentEnabled: true,
    executeAgent: async () => { throw new StreamFailure('SESSION_BUSY', 'busy'); },
  });
  const token = (await (await ticket('alice')).json()).ticket;
  const client = connect();
  await once(client, 'open');
  client.send(JSON.stringify({ type: 'authenticate', ticket: token }));
  await once(client, 'message');
  upstream().send(JSON.stringify({ type: 'tool_call', callId: 'busy', message: 'check' }));
  const deadline = Date.now() + 3000;
  while (!received.some(event => event.type === 'tool_result')) {
    if (Date.now() > deadline) throw Error('Missing busy result');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(JSON.parse(received.find(event => event.type === 'tool_result').output).code, 'SESSION_BUSY');
  client.close();
});

test('selected voice tool reports model failures to both user and voice model', async t => {
  const { StreamFailure } = await import('../src/utils/sse.ts');
  const { ticket, connect, upstream, received } = await setup(t, {
    toolsAvailable: true, agentEnabled: true,
    executeAgent: async () => { throw new StreamFailure('MODEL_ERROR', 'internal upstream error'); },
  });
  const token = (await (await ticket('alice')).json()).ticket;
  const client = connect();
  await once(client, 'open');
  client.send(JSON.stringify({ type: 'authenticate', ticket: token }));
  await once(client, 'message');
  const messages = [];
  client.on('message', data => messages.push(JSON.parse(data.toString())));
  upstream().send(JSON.stringify({ type: 'tool_call', callId: 'failed', message: 'check' }));
  const deadline = Date.now() + 3000;
  while (!received.some(event => event.type === 'tool_result') || !messages.some(event => event.status === 'error')) {
    if (Date.now() > deadline) throw Error('Missing selected agent error');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const output = JSON.parse(received.find(event => event.type === 'tool_result').output);
  assert.equal(output.code, 'MODEL_ERROR');
  assert.match(output.message, /模型服務發生錯誤/);
  assert.equal(messages.find(event => event.status === 'error').message, output.message);
  assert.doesNotMatch(JSON.stringify(output), /internal upstream error/);
  client.close();
});

test('selected voice tool returns a paused run for user confirmation', async t => {
  let executions = 0;
  const { ticket, connect, upstream, received } = await setup(t, {
    toolsAvailable: true, agentEnabled: true,
    executeAgent: async () => { executions++; return { runId: 'run-1', text: 'Partial progress', paused: true }; },
  });
  const token = (await (await ticket('alice')).json()).ticket;
  const client = connect();
  await once(client, 'open');
  client.send(JSON.stringify({ type: 'authenticate', ticket: token }));
  await once(client, 'message');
  const messages = [];
  client.on('message', data => messages.push(JSON.parse(data.toString())));
  upstream().send(JSON.stringify({ type: 'tool_call', callId: 'paused', message: 'check' }));
  const deadline = Date.now() + 3000;
  while (!received.some(event => event.type === 'tool_result') || !messages.some(event => event.status === 'needs_confirmation')) {
    if (Date.now() > deadline) throw Error('Missing paused agent result');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const output = JSON.parse(received.find(event => event.type === 'tool_result').output);
  assert.equal(output.status, 'needs_confirmation');
  assert.equal(output.result, 'Partial progress');
  assert.match(output.message, /沒有新回覆前不會自動續跑/);
  assert.equal(messages.find(event => event.status === 'needs_confirmation').message, output.message);
  assert.equal(executions, 1);
  upstream().send(JSON.stringify({ type: 'tool_call', callId: 'without-reply', message: 'continue' }));
  while (!received.some(event => event.type === 'tool_result' && event.callId === 'without-reply')) {
    if (Date.now() > deadline) throw Error('Missing blocked continuation result');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(executions, 1);
  assert.equal(JSON.parse(received.find(event => event.callId === 'without-reply').output).status, 'needs_confirmation');
  upstream().send(JSON.stringify({ type: 'user_turn' }));
  upstream().send(JSON.stringify({ type: 'tool_call', callId: 'after-reply', message: 'continue' }));
  while (!received.some(event => event.type === 'tool_result' && event.callId === 'after-reply')) {
    if (Date.now() > deadline) throw Error('Missing confirmed continuation result');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(executions, 2);
  client.close();
});

test('voice tool cannot be enabled by the service when the entrance has not enabled it', async t => {
  const { ticket, connect } = await setup(t, { toolsAvailable: true });
  const token = (await (await ticket('alice')).json()).ticket;
  const client = connect();
  await once(client, 'open');
  client.send(JSON.stringify({ type: 'authenticate', ticket: token }));
  const [data] = await once(client, 'message');
  assert.match(JSON.parse(data.toString()).message, /尚未.*啟用/);
  client.close();
});

test('voice gateway rejects the retired voice delegation mode', async t => {
  const { ticket, connect } = await setup(t, { toolsAvailable: true, agentEnabled: true, toolMode: 'delegation' });
  const token = (await (await ticket('alice')).json()).ticket;
  const client = connect();
  await once(client, 'open');
  client.send(JSON.stringify({ type: 'authenticate', ticket: token }));
  const [message] = await once(client, 'message');
  assert.match(JSON.parse(message.toString()).message, /模式不相容/);
  client.close();
});

test('a completed task is not returned after the bound session is revoked', async t => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const { ticket, connect, upstream, session, received } = await setup(t, {
    toolsAvailable: true, agentEnabled: true,
    executeAgent: async () => { await pending; return { runId: 'run', text: 'result' }; },
  });
  const token = (await (await ticket('alice')).json()).ticket;
  const client = connect();
  await once(client, 'open');
  client.send(JSON.stringify({ type: 'authenticate', ticket: token }));
  await once(client, 'message');
  upstream().send(JSON.stringify({ type: 'tool_call', callId: 'call', message: 'check' }));
  await once(client, 'message');
  session.status = 'deleting';
  const closed = once(client, 'close');
  release();
  assert.equal((await closed)[0], 4403);
  assert.equal(received.some(event => event.type === 'tool_result'), false);
});

test('browser cannot forge a tool result', async t => {
  const { ticket, connect } = await setup(t);
  const token = (await (await ticket('alice')).json()).ticket;
  const client = connect();
  await once(client, 'open');
  client.send(JSON.stringify({ type: 'authenticate', ticket: token }));
  await once(client, 'message');
  client.send(JSON.stringify({ type: 'tool_result', callId: 'x', output: '{}' }));
  const [code] = await once(client, 'close');
  assert.equal(code, 1008);
});

test('selected local agent returns only its final turn even with no reported token usage', async t => {
  const { runVoiceAgent } = await import('../src/voice/voice-agent-run.ts');
  const { readNodePolicy } = await import('../src/orchestrator/execution-policy.ts');
  const runner = createServer((req, res) => {
    if (req.url !== '/sessions/session/prompt/stream') return res.writeHead(404).end();
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const request = JSON.parse(body);
      assert.equal(request.userId, 'alice');
      assert.equal(request.agentId, 'main');
      assert.equal(request.message, 'check');
      const events = [
        { type: 'session_start', runId: request.runId, policy: readNodePolicy() },
        { type: 'turn_start' }, { type: 'text_delta', delta: 'intermediate' },
        { type: 'turn_start' }, { type: 'text_delta', delta: 'final result' },
        { type: 'done', usage: { inputTokens: 0, outputTokens: 0 } },
      ];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  runner.listen(0, '127.0.0.1');
  await once(runner, 'listening');
  t.after(() => runner.close());
  const records = [], outcomes = [], usage = [];
  const store = {
    getByAgent: () => ({ sessionId: 'session', agentId: 'main', userId: 'alice', mode: 'direct', status: 'active', agentEndpoint: `http://127.0.0.1:${runner.address().port}` }),
    recordRun: async (...args) => records.push(args),
    finishRun: async (...args) => outcomes.push(args),
    updateUsage: async (...args) => usage.push(args),
  };
  const result = await runVoiceAgent(store, { sessionId: 'session', agentId: 'main', userId: 'alice' }, 'check');
  assert.equal(result.text, 'final result');
  assert.equal(records[0][1], result.runId);
  assert.equal(outcomes[0][2].status, 'done');
  assert.equal(usage[0][2].outputTokens, 0);
  await assert.rejects(runVoiceAgent(store, { sessionId: 'session', agentId: 'main', userId: 'bob' }, 'denied'), /對話不存在/);
});

test('selected local agent records model errors without reporting success', async t => {
  const { runVoiceAgent } = await import('../src/voice/voice-agent-run.ts');
  const { readNodePolicy } = await import('../src/orchestrator/execution-policy.ts');
  const runner = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const request = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const event of [
        { type: 'session_start', runId: request.runId, policy: readNodePolicy() },
        { type: 'error', code: 'MODEL_ERROR', message: '404 Not Found' },
      ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  runner.listen(0, '127.0.0.1');
  await once(runner, 'listening');
  t.after(async () => { runner.closeAllConnections(); await new Promise(resolve => runner.close(resolve)); });
  const outcomes = [];
  const store = {
    getByAgent: () => ({ sessionId: 'session', agentId: 'main', userId: 'alice', mode: 'direct', status: 'active', agentEndpoint: `http://127.0.0.1:${runner.address().port}` }),
    recordRun: async () => {}, finishRun: async (...args) => outcomes.push(args),
  };
  await assert.rejects(runVoiceAgent(store, { sessionId: 'session', agentId: 'main', userId: 'alice' }, 'check'),
    error => error.code === 'MODEL_ERROR' && /模型服務發生錯誤/.test(error.message));
  assert.equal(outcomes[0][2].status, 'error');
  assert.equal(outcomes[0][2].errorCode, 'MODEL_ERROR');
});

test('selected local agent returns a paused run without claiming completion', async t => {
  const { runVoiceAgent } = await import('../src/voice/voice-agent-run.ts');
  const { readNodePolicy } = await import('../src/orchestrator/execution-policy.ts');
  const runner = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const request = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const event of [
        { type: 'session_start', runId: request.runId, policy: readNodePolicy() },
        { type: 'turn_start' }, { type: 'text_delta', delta: 'Partial progress' },
        { type: 'done', paused: true, usage: { inputTokens: 2, outputTokens: 1 } },
      ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  runner.listen(0, '127.0.0.1');
  await once(runner, 'listening');
  t.after(async () => { runner.closeAllConnections(); await new Promise(resolve => runner.close(resolve)); });
  const store = {
    getByAgent: () => ({ sessionId: 'session', agentId: 'main', userId: 'alice', mode: 'direct', status: 'active', agentEndpoint: `http://127.0.0.1:${runner.address().port}` }),
    recordRun: async () => {}, finishRun: async () => {}, updateUsage: async () => {},
  };
  const result = await runVoiceAgent(store, { sessionId: 'session', agentId: 'main', userId: 'alice' }, 'check');
  assert.equal(result.paused, true);
  assert.equal(result.text, 'Partial progress');
});

test('selected voice turns use the same direct Session with separate Runs', async t => {
  const { runVoiceAgent } = await import('../src/voice/voice-agent-run.ts');
  const { readNodePolicy } = await import('../src/orchestrator/execution-policy.ts');
  const requests = [];
  const runner = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.url !== '/sessions/current-session/prompt/stream') return res.writeHead(404).end();
      const request = JSON.parse(body);
      requests.push(request);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const event of [
        { type: 'session_start', runId: request.runId, policy: readNodePolicy() },
        { type: 'turn_start' },
        { type: 'text_delta', delta: requests.length === 1 ? 'remembered' : 'continued from remembered' },
        { type: 'done', usage: { inputTokens: 2, outputTokens: 1 } },
      ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  runner.listen(0, '127.0.0.1');
  await once(runner, 'listening');
  t.after(async () => { runner.closeAllConnections(); await new Promise(resolve => runner.close(resolve)); });
  const session = {
    sessionId: 'current-session', agentId: 'main', userId: 'alice', mode: 'direct', status: 'active',
    agentEndpoint: `http://127.0.0.1:${runner.address().port}`,
  };
  const store = {
    getByAgent: (id, agent) => id === session.sessionId && agent === session.agentId ? session : undefined,
    recordRun: async () => {}, finishRun: async () => {}, updateUsage: async () => {},
  };
  const binding = { userId: 'alice', agentId: 'main', sessionId: 'current-session' };
  const first = await runVoiceAgent(store, binding, 'remember this');
  const second = await runVoiceAgent(store, binding, 'continue');
  assert.notEqual(first.runId, second.runId);
  assert.deepEqual(requests.map(request => request.sessionId), ['current-session', 'current-session']);
  assert.deepEqual(requests.map(request => request.message), ['remember this', 'continue']);
  assert.equal(second.text, 'continued from remembered');
});

for (const runtime of ['native', 'adk']) {
test(`${runtime}: voice model tool crosses the gateway to the bound agent and returns audio`, async t => {
  const voiceSource = path.resolve(import.meta.dirname, '..', '..', 'voice', 'src', 'server.ts');
  if (!existsSync(voiceSource)) return t.skip('voice source is not present in this workspace');
  const { createVoiceServer } = await import(pathToFileURL(voiceSource).href);
  if (runtime === 'adk') {
    await import(pathToFileURL(path.resolve(import.meta.dirname, '..', '..', 'voice', 'src', 'agent', 'adk-session.ts')).href);
  }
  const { readNodePolicy } = await import('../src/orchestrator/execution-policy.ts');
  const providerServer = createServer();
  const provider = new WebSocketServer({ server: providerServer });
  let toolResult;
  provider.on('connection', socket => {
    socket.on('message', raw => {
      const event = JSON.parse(raw.toString());
      if (event.type === 'session.update') socket.send(JSON.stringify({ type: 'session.updated' }));
      if (event.type === 'input_audio_buffer.commit') {
        socket.send(JSON.stringify({ type: 'response.created', response: { id: 'tool-response' } }));
        socket.send(JSON.stringify({
          type: 'response.function_call_arguments.done', response_id: 'tool-response',
          call_id: 'voice-call', name: 'ask_selected_agent', arguments: '{"message":"check status"}',
        }));
        socket.send(JSON.stringify({ type: 'response.done', response: { id: 'tool-response', status: 'completed' } }));
      }
      if (event.type === 'conversation.item.create') {
        toolResult = event.item;
        socket.send(JSON.stringify({ type: 'response.created', response: { id: 'answer' } }));
        socket.send(JSON.stringify({ type: 'response.audio.delta', response_id: 'answer', delta: 'AAE=' }));
        socket.send(JSON.stringify({ type: 'response.done', response: { id: 'answer', status: 'completed' } }));
      }
    });
  });
  providerServer.listen(0, '127.0.0.1');
  await once(providerServer, 'listening');
  const runner = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const value = JSON.parse(body);
      assert.equal(value.userId, 'alice');
      assert.equal(value.agentId, 'main');
      assert.equal(value.message, 'check status');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const event of [
        { type: 'session_start', runId: value.runId, policy: readNodePolicy() },
        { type: 'turn_start' }, { type: 'text_delta', delta: 'actual agent result' },
        { type: 'done', usage: { inputTokens: 2, outputTokens: 1 } },
      ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  runner.listen(0, '127.0.0.1');
  await once(runner, 'listening');
  const voice = createVoiceServer({
    adapter: 'realtime-events', outputFormat: 'pcm16le', host: '127.0.0.1', port: 1,
    serviceSecret: 's'.repeat(32), upstreamUrl: `ws://127.0.0.1:${providerServer.address().port}/realtime`,
    model: 'test-model', apiKey: 'test-key', profile: 'auto-live', runtime, displayName: 'Test',
    dataLocation: 'external', agentToolEnabled: true,
  });
  voice.listen(0, '127.0.0.1');
  await once(voice, 'listening');
  const session = {
    sessionId: 'session', agentId: 'main', userId: 'alice', mode: 'direct', status: 'active',
    agentEndpoint: `http://127.0.0.1:${runner.address().port}`,
  };
  const store = {
    getByAgent: (id, agent) => id === 'session' && agent === 'main' ? session : undefined,
    recordRun: async () => {}, finishRun: async () => {}, updateUsage: async () => {},
  };
  const gateway = new VoiceGateway(store, {
    VOICE_SERVICE_URL: `ws://127.0.0.1:${voice.address().port}/voice`,
    VOICE_SERVICE_SECRET: 's'.repeat(32), VOICE_ALLOWED_ORIGINS: 'https://example.invalid',
    VOICE_AGENT_TOOL_ENABLED: 'true',
  });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { userId: 'alice', roles: ['user'] }; next(); });
  app.use('/api/voice', gateway.router());
  const entry = createServer(app);
  entry.on('upgrade', (req, socket, head) => gateway.upgrade(req, socket, head));
  entry.listen(0, '127.0.0.1');
  await once(entry, 'listening');
  t.after(async () => {
    gateway.close();
    for (const socket of provider.clients) socket.terminate();
    provider.close();
    for (const server of [entry, voice, runner, providerServer]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
  const base = `http://127.0.0.1:${entry.address().port}`;
  const ticket = await (await fetch(`${base}/api/voice/tickets`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: 'session', agentId: 'main' }),
  })).json();
  const client = new WebSocket(base.replace('http:', 'ws:') + '/api/voice/ws', { origin: 'https://example.invalid' });
  const messages = [];
  client.on('message', raw => messages.push(JSON.parse(raw.toString())));
  await once(client, 'open');
  client.send(JSON.stringify({ type: 'authenticate', ticket: ticket.ticket }));
  const waitFor = async predicate => {
    const deadline = Date.now() + 5000;
    while (!messages.some(predicate) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(messages.some(predicate), JSON.stringify(messages));
  };
  await waitFor(event => event.type === 'ready');
  client.send(JSON.stringify({ type: 'start' }));
  await waitFor(event => event.type === 'recording');
  client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
  client.send(JSON.stringify({ type: 'end' }));
  await waitFor(event => event.type === 'audio' && event.outputId === 'answer');
  assert.ok(messages.some(event => event.type === 'tool_status' && event.status === 'running'));
  assert.ok(messages.some(event => event.type === 'tool_status' && event.status === 'done'));
  assert.equal(toolResult.call_id, 'voice-call');
  assert.deepEqual(JSON.parse(toolResult.output), { status: 'completed', result: 'actual agent result' });
  client.close();
});
}
