import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';
import { createVoiceServer } from '../dist/server.js';
import { readConfig } from '../dist/config.js';

await import('../dist/agent/adk-session.js');

function events(socket) {
  const queue = [], listeners = new Set();
  socket.on('message', data => {
    queue.push(JSON.parse(data.toString()));
    for (const listener of listeners) listener();
  });
  const receive = async type => {
    const deadline = Date.now() + 3000;
    for (;;) {
      const index = queue.findIndex(event => event.type === type);
      if (index >= 0) return queue.splice(index, 1)[0];
      if (Date.now() >= deadline) throw Error(`Missing event ${type}`);
      await new Promise(resolve => {
        const timer = setTimeout(() => { listeners.delete(done); resolve(); }, 100);
        const done = () => { clearTimeout(timer); listeners.delete(done); resolve(); };
        listeners.add(done);
      });
    }
  };
  receive.pending = type => queue.filter(event => event.type === type).length;
  return receive;
}

async function waitForReceived(received, type, count = 1) {
  const deadline = Date.now() + 3000;
  while (received.filter(event => event.type === type).length < count) {
    if (Date.now() >= deadline) throw Error(`Missing upstream ${type}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function setup(t, profile, agentToolEnabled = false, sessionUpdate, setupEvent = 'ready', runtime = 'native', agentDir) {
  const upstreamServer = createServer();
  const upstream = new WebSocketServer({ server: upstreamServer });
  let upstreamSocket;
  const received = [];
  upstream.on('connection', (socket, request) => {
    upstreamSocket = socket;
    assert.equal(request.headers.authorization, 'Bearer test-provider-key');
    assert.equal(new URL(request.url, 'http://localhost').searchParams.get('model'), 'test-model');
    socket.send(JSON.stringify({ type: 'session.created' }));
    socket.on('message', data => {
      const event = JSON.parse(data.toString());
      received.push(event);
      if (event.type === 'session.update') socket.send(JSON.stringify({ type: 'session.updated', session: sessionUpdate ?? event.session }));
      if (event.type === 'input_audio_buffer.commit' && profile === 'explicit-create') {
        socket.send(JSON.stringify({ type: 'input_audio_buffer.committed' }));
        socket.send(JSON.stringify({ type: 'input_audio_buffer.committed' }));
      }
    });
  });
  upstreamServer.listen(0, '127.0.0.1');
  await once(upstreamServer, 'listening');
  const config = {
    adapter: 'realtime-events', outputFormat: 'pcm16le',
    host: '127.0.0.1', port: 1, serviceSecret: 's'.repeat(32),
    upstreamUrl: `ws://127.0.0.1:${upstreamServer.address().port}/realtime`,
    model: 'test-model', apiKey: 'test-provider-key', profile, runtime, agentDir, displayName: 'Test', dataLocation: 'external', agentToolEnabled,
  };
  const service = createVoiceServer(config);
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  t.after(async () => {
    for (const client of upstream.clients) client.terminate();
    upstream.close();
    service.closeAllConnections();
    await new Promise(resolve => service.close(resolve));
    upstreamServer.closeAllConnections();
    await new Promise(resolve => upstreamServer.close(resolve));
  });
  const client = new WebSocket(`ws://127.0.0.1:${service.address().port}/voice`, {
    headers: { Authorization: `Bearer ${config.serviceSecret}` },
  });
  const receive = events(client);
  await once(client, 'open');
  const ready = await receive(setupEvent);
  if (setupEvent === 'ready') assert.equal(ready.dataLocation, 'external');
  return { client, receive, received, ready, servicePort: service.address().port, upstream: () => upstreamSocket };
}

for (const runtime of ['native', 'adk']) {
test(`${runtime} loads agent instructions and skill tools without executing or forwarding scripts`, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'voice-resources-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, 'skills', 'device-help', 'references'), { recursive: true });
  await writeFile(path.join(directory, 'AGENTS.md'), 'Custom voice agent instructions');
  await writeFile(path.join(directory, 'skills', 'device-help', 'SKILL.md'),
    '---\nname: device-help\ndescription: Help with devices\n---\nUse the device reference.');
  await writeFile(path.join(directory, 'skills', 'device-help', 'references', 'guide.md'), 'Reference content');
  const { client, receive, received, upstream } =
    await setup(t, 'auto-live', true, undefined, 'ready', runtime, directory);
  const session = received.find(event => event.type === 'session.update').session;
  assert.match(session.instructions, /Custom voice agent instructions/);
  assert.match(session.instructions, /device-help/);
  assert.deepEqual(session.tools.map(tool => tool.name), ['ask_selected_agent', 'load_skill', 'read_skill_reference']);
  let count = 0;
  const invoke = async (id, name, args) => {
    upstream().send(JSON.stringify({ type: 'response.created', response: { id } }));
    await receive('waiting');
    upstream().send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: id,
      call_id: id, name, arguments: JSON.stringify(args) }));
    upstream().send(JSON.stringify({ type: 'response.done', response: { id, status: 'completed' } }));
    await receive('done');
    await waitForReceived(received, 'conversation.item.create', ++count);
    return JSON.parse(received.filter(event => event.type === 'conversation.item.create').at(-1).item.output);
  };
  assert.equal((await invoke('not-loaded', 'read_skill_reference', { name: 'device-help', path: 'references/guide.md' })).status, 'error');
  assert.equal((await invoke('skill', 'load_skill', { name: 'device-help' })).instructions, 'Use the device reference.');
  assert.equal((await invoke('reference', 'read_skill_reference', { name: 'device-help', path: 'references/guide.md' })).content, 'Reference content');
  assert.equal(receive.pending('tool_call'), 0);
  client.close();
});
}

test('native server-vad returns skill results and requests a continuation', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'voice-resources-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, 'skills', 'sample'), { recursive: true });
  await writeFile(path.join(directory, 'AGENTS.md'), 'Custom agent');
  await writeFile(path.join(directory, 'skills', 'sample', 'SKILL.md'), '---\nname: sample\ndescription: Test\n---\nSkill body');
  const { client, receive, received, upstream } =
    await setup(t, 'server-vad', false, undefined, 'ready', 'native', directory);
  const definitions = received.find(event => event.type === 'session.update').session.tools.map(tool => tool.function.name);
  assert.deepEqual(definitions, ['load_skill', 'read_skill_reference']);
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'skill-response' } }));
  await receive('waiting');
  upstream().send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: 'skill-response',
    call_id: 'skill-call', name: 'load_skill', arguments: '{"name":"sample"}' }));
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'skill-response', status: 'completed' } }));
  await receive('done');
  await waitForReceived(received, 'conversation.item.create');
  await waitForReceived(received, 'response.create');
  assert.equal(received.find(event => event.type === 'conversation.item.create').item.call_id, 'skill-call');
  assert.equal(receive.pending('tool_call'), 0);
  client.close();
});

for (const runtime of ['native', 'adk']) {
  for (const profile of ['auto-live', 'server-vad']) {
    test(`${runtime} ${profile}: reports a new selected-agent user turn`, async t => {
      const { client, receive, upstream } = await setup(t, profile, true, undefined, 'ready', runtime);
      if (profile === 'auto-live') {
        client.send(JSON.stringify({ type: 'start' }));
        await receive('recording');
        client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
        client.send(JSON.stringify({ type: 'end' }));
      } else {
        upstream().send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
      }
      assert.deepEqual(await receive('user_turn'), { type: 'user_turn' });
      client.close();
    });
  }
}

test('native reports missing agent instructions without connecting upstream', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'voice-resources-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { client, ready, received } =
    await setup(t, 'auto-live', false, undefined, 'error', 'native', directory);
  assert.match(ready.message, /無法啟動/);
  assert.equal(received.length, 0);
  client.close();
});

for (const profile of ['auto-commit', 'explicit-create']) {
  test(`${profile}: configures and completes one audio turn without duplicate output`, async t => {
    const { client, receive, received, upstream } = await setup(t, profile);
    const configuration = received.find(event => event.type === 'session.update');
    assert.match(configuration.session.instructions, /獨立的即時語音代理人/);
    if (profile === 'auto-commit') {
      assert.equal(configuration.session.audio.input.turn_detection, null);
      assert.equal(configuration.session.audio.input.format.rate, 16000);
    } else {
      assert.equal(configuration.session.turn_detection, null);
      assert.ok(configuration.event_id);
    }
    client.send(JSON.stringify({ type: 'start' }));
    await receive('recording');
    client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
    client.send(JSON.stringify({ type: 'end' }));
    await waitForReceived(received, 'input_audio_buffer.commit');
    await receive('waiting');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(received.filter(event => event.type === 'input_audio_buffer.commit').length, 1);
    assert.equal(received.filter(event => event.type === 'response.create').length, profile === 'explicit-create' ? 1 : 0);
    if (profile === 'explicit-create') {
      const ids = received.map(event => event.event_id);
      assert.equal(new Set(ids).size, ids.length);
    }
    const audioType = profile === 'auto-commit' ? 'response.output_audio.delta' : 'response.audio.delta';
    upstream().send(JSON.stringify({ type: audioType, event_id: 'same', delta: 'AAE=' }));
    upstream().send(JSON.stringify({ type: audioType, event_id: 'same', delta: 'AAE=' }));
    upstream().send(JSON.stringify({ type: 'response.done', response: { status: 'completed' } }));
    const sound = await receive('audio');
    const done = await receive('done');
    assert.equal(sound.audio, 'AAE=');
    assert.equal(done.outputId, sound.outputId);
    assert.equal(done.interrupted, false);
    await receive('ready');
    assert.equal(receive.pending('audio'), 0);
    client.close();
  });
}

test('interruption discards late audio and waits for the original response', async t => {
  const { client, receive, upstream } = await setup(t, 'auto-commit');
  client.send(JSON.stringify({ type: 'start' }));
  await receive('recording');
  client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
  client.send(JSON.stringify({ type: 'end' }));
  await receive('waiting');
  client.send(JSON.stringify({ type: 'interrupt' }));
  await receive('interrupted');
  upstream().send(JSON.stringify({ type: 'response.output_audio.delta', delta: 'AAE=' }));
  upstream().send(JSON.stringify({ type: 'response.done', response: { status: 'cancelled' } }));
  assert.equal((await receive('done')).interrupted, true);
  await receive('ready');
  assert.equal(receive.pending('audio'), 0);
  client.close();
});

test('a completed response without audio is reported as an error', async t => {
  const { client, receive, upstream } = await setup(t, 'auto-commit');
  client.send(JSON.stringify({ type: 'start' }));
  await receive('recording');
  client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
  client.send(JSON.stringify({ type: 'end' }));
  await receive('waiting');
  upstream().send(JSON.stringify({ type: 'response.done' }));
  assert.match((await receive('error')).message, /沒有回傳音訊/);
});

test('voice service rejects requests without its service secret', async t => {
  const { servicePort } = await setup(t, 'auto-commit');
  const denied = new WebSocket(`ws://127.0.0.1:${servicePort}/voice`);
  denied.on('error', () => {});
  const status = await new Promise(resolve => {
    denied.on('unexpected-response', (_request, response) => {
      resolve(response.statusCode);
      denied.terminate();
    });
  });
  assert.equal(status, 401);
});

test('configuration requires explicit PCM format and a secure upstream URL', () => {
  const env = {
    VOICE_SERVICE_SECRET: 's'.repeat(32), VOICE_ADAPTER: 'realtime-events',
    VOICE_UPSTREAM_URL: 'wss://example.invalid/realtime', VOICE_PROFILE: 'auto-commit',
    VOICE_MODEL_ID: 'test-model', VOICE_API_KEY: 'test-key', VOICE_DISPLAY_NAME: 'Test', VOICE_DATA_LOCATION: 'external',
  };
  assert.throws(() => readConfig(env), /VOICE_OUTPUT_FORMAT/);
  assert.throws(() => readConfig({ ...env, VOICE_OUTPUT_FORMAT: 'pcm16le', VOICE_UPSTREAM_URL: 'ws://example.invalid/realtime' }), /must use wss/);
  assert.equal(readConfig({ ...env, VOICE_OUTPUT_FORMAT: 'pcm16le' }).profile, 'auto-commit');
  assert.equal(readConfig({ ...env, VOICE_OUTPUT_FORMAT: 'pcm16le', VOICE_UPSTREAM_URL: 'ws://127.0.0.1:1234/realtime' }).upstreamUrl, 'ws://127.0.0.1:1234/realtime');
  assert.throws(() => readConfig({ ...env, VOICE_OUTPUT_FORMAT: 'pcm16le', VOICE_AGENT_TOOL_ENABLED: 'true' }), /requires a live profile/);
  const live = readConfig({ ...env, VOICE_OUTPUT_FORMAT: 'pcm16le', VOICE_PROFILE: 'auto-live', VOICE_AGENT_TOOL_ENABLED: 'true' });
  assert.equal(live.agentToolEnabled, true);
  assert.equal(live.runtime, 'native');
  assert.throws(() => readConfig({ ...env, VOICE_OUTPUT_FORMAT: 'pcm16le', VOICE_RUNTIME: 'adk' }), /requires a live profile/);
  assert.equal(readConfig({ ...env, VOICE_OUTPUT_FORMAT: 'pcm16le', VOICE_PROFILE: 'auto-live', VOICE_RUNTIME: 'adk' }).runtime, 'adk');
  assert.throws(() => readConfig({
    ...env, VOICE_OUTPUT_FORMAT: 'pcm16le', VOICE_PROFILE: 'auto-live', VOICE_RUNTIME: 'adk', ADK_TELEMETRY_IGNORE_RUN_CONFIG: 'true',
  }), /ADK_TELEMETRY_IGNORE_RUN_CONFIG/);
  assert.throws(() => readConfig({
    ...env, VOICE_OUTPUT_FORMAT: 'pcm16le', VOICE_PROFILE: 'auto-live', VOICE_TOOL_MODE: 'delegation',
  }), /Unsupported removed configuration.*VOICE_TOOL_MODE/);
  assert.throws(() => readConfig({
    ...env, VOICE_OUTPUT_FORMAT: 'pcm16le', VOICE_INSTRUCTIONS: 'old instructions',
  }), /Unsupported removed configuration.*VOICE_INSTRUCTIONS/);
});

for (const profile of ['auto-live', 'server-vad']) {
  test(`ADK ${profile}: interruption preserves the next turn and filters old audio`, async t => {
    const { client, receive, received, upstream } = await setup(t, profile, false, undefined, 'ready', 'adk');
    if (profile === 'auto-live') {
      client.send(JSON.stringify({ type: 'start' }));
      await receive('recording');
      client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
      client.send(JSON.stringify({ type: 'end' }));
      await waitForReceived(received, 'input_audio_buffer.commit');
    } else {
      client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
      await waitForReceived(received, 'input_audio_buffer.append');
      upstream().send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
    }
    upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'old' } }));
    await receive('waiting');
    upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'old', delta: 'AAE=' }));
    assert.equal((await receive('audio')).outputId, 'old');
    client.send(JSON.stringify({ type: 'interrupt' }));
    assert.equal((await receive('interrupted')).outputId, 'old');
    if (profile === 'auto-live') {
      client.send(JSON.stringify({ type: 'start' }));
      await receive('recording');
      client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
      client.send(JSON.stringify({ type: 'end' }));
      await waitForReceived(received, 'input_audio_buffer.commit', 2);
    } else {
      client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
      await waitForReceived(received, 'input_audio_buffer.append', 2);
      upstream().send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
    }
    upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'new' } }));
    await receive('waiting');
    upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'old', delta: 'AAE=' }));
    upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'old', status: 'cancelled' } }));
    upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'new', delta: 'AAE=' }));
    upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'new', status: 'completed' } }));
    assert.equal((await receive('done')).outputId, 'old');
    assert.equal((await receive('audio')).outputId, 'new');
    assert.equal((await receive('done')).outputId, 'new');
    assert.equal(receive.pending('audio'), 0);
    client.close();
  });
}

for (const profile of ['auto-live', 'server-vad']) {
  test(`ADK ${profile}: exposes the selected agent tool and preserves call IDs`, async t => {
    const { client, receive, received, upstream } =
      await setup(t, profile, true, undefined, 'ready', 'adk');
    const tools = received.find(event => event.type === 'session.update').session.tools;
    const definitions = tools.map(tool => profile === 'auto-live' ? tool : tool.function);
    assert.deepEqual(definitions.map(tool => tool.name), ['ask_selected_agent']);
    assert.deepEqual(definitions[0].parameters.required, ['message']);
    for (const [index, [id, message]] of [['first', 'check equipment'], ['followup', 'Taipei']].entries()) {
      upstream().send(JSON.stringify({ type: 'response.created', response: { id } }));
      await receive('waiting');
      upstream().send(JSON.stringify({ type: 'response.function_call_arguments.done',
        response_id: id, call_id: id, name: 'ask_selected_agent', arguments: JSON.stringify({ message }) }));
      assert.deepEqual(await receive('tool_call'), { type: 'tool_call', callId: id, message });
      upstream().send(JSON.stringify({ type: 'response.done', response: { id, status: 'completed' } }));
      await receive('done');
      client.send(JSON.stringify({ type: 'tool_result', callId: id, output: '{"status":"completed"}' }));
      await waitForReceived(received, 'conversation.item.create', index + 1);
      assert.equal(received.filter(event => event.type === 'conversation.item.create').at(-1).item.call_id, id);
      if (profile === 'server-vad') {
        await waitForReceived(received, 'response.create', index + 1);
        upstream().send(JSON.stringify({ type: 'response.created', response: { id: id + '-answer' } }));
        await receive('waiting');
        upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: id + '-answer', delta: 'AAE=' }));
        upstream().send(JSON.stringify({ type: 'response.done', response: { id: id + '-answer', status: 'completed' } }));
        await receive('audio');
        await receive('done');
      }
    }
    client.close();
  });
}

test('ADK tool work does not block a new turn and returns the original call ID', async t => {
  const { client, receive, received, upstream } = await setup(t, 'auto-live', true, undefined, 'ready', 'adk');
  client.send(JSON.stringify({ type: 'start' }));
  await receive('recording');
  client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
  client.send(JSON.stringify({ type: 'end' }));
  await waitForReceived(received, 'input_audio_buffer.commit');
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'tool-response' } }));
  await receive('waiting');
  upstream().send(JSON.stringify({
    type: 'response.function_call_arguments.done', response_id: 'tool-response',
    name: 'ask_selected_agent', call_id: 'call-1', arguments: JSON.stringify({ message: 'look up the answer' }),
  }));
  const call = await receive('tool_call');
  assert.equal(call.callId, 'call-1');
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'tool-response', status: 'completed' } }));
  await receive('done');
  client.send(JSON.stringify({ type: 'start' }));
  await receive('recording');
  client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
  client.send(JSON.stringify({ type: 'end' }));
  await waitForReceived(received, 'input_audio_buffer.commit', 2);
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'other-response' } }));
  await receive('waiting');
  upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'other-response', delta: 'AAE=' }));
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'other-response', status: 'completed' } }));
  assert.equal((await receive('audio')).outputId, 'other-response');
  await receive('done');
  client.send(JSON.stringify({ type: 'tool_result', callId: 'call-1', output: JSON.stringify({ status: 'complete' }) }));
  await waitForReceived(received, 'conversation.item.create');
  const output = received.find(event => event.type === 'conversation.item.create');
  assert.equal(output.item.call_id, 'call-1');
  assert.deepEqual(JSON.parse(output.item.output), { status: 'complete' });
  client.close();
});

test('ADK auto-live tolerates an unmatched empty completion while a tool is pending', async t => {
  const { client, receive, received, upstream } =
    await setup(t, 'auto-live', true, undefined, 'ready', 'adk');
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'tool-response' } }));
  await receive('waiting');
  upstream().send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: 'tool-response',
    name: 'ask_selected_agent', call_id: 'call-1', arguments: '{"message":"check"}' }));
  await receive('tool_call');
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'tool-response', status: 'completed' } }));
  await receive('done');
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'extra', status: 'completed', output: [] } }));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(receive.pending('error'), 0);
  client.send(JSON.stringify({ type: 'tool_result', callId: 'call-1', output: '{"status":"completed","result":"ok"}' }));
  await waitForReceived(received, 'conversation.item.create');
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'answer' } }));
  await receive('waiting');
  upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'answer', delta: 'AAE=' }));
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'answer', status: 'completed' } }));
  assert.equal((await receive('audio')).outputId, 'answer');
  assert.equal((await receive('done')).outputId, 'answer');
  client.close();
});

for (const response of [
  { id: 'extra', status: 'failed', output: [] },
  { id: 'extra', status: 'completed', output: [{ type: 'message' }] },
  { status: 'completed', output: [] },
]) {
  test(`auto-live rejects an invalid unmatched completion during a pending tool: ${response.status}/${response.id ?? 'missing'}/${response.output.length}`, async t => {
    const { client, receive, upstream } = await setup(t, 'auto-live', true, undefined, 'ready', 'adk');
    upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'tool-response' } }));
    await receive('waiting');
    upstream().send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: 'tool-response',
      name: 'ask_selected_agent', call_id: 'call-1', arguments: '{"message":"check"}' }));
    await receive('tool_call');
    upstream().send(JSON.stringify({ type: 'response.done', response }));
    assert.match((await receive('error')).message, /終態/);
    client.close();
  });
}

test('auto-live rejects an unmatched empty completion without a pending tool or interruption', async t => {
  const { client, receive, upstream } = await setup(t, 'auto-live', true, undefined, 'ready', 'adk');
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'extra', status: 'completed', output: [] } }));
  assert.match((await receive('error')).message, /終態/);
  client.close();
});

test('server-vad rejects an unmatched empty completion during a pending tool', async t => {
  const { client, receive, upstream } = await setup(t, 'server-vad', true, undefined, 'ready', 'adk');
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'tool-response' } }));
  await receive('waiting');
  upstream().send(JSON.stringify({ type: 'response.function_call_arguments.done', response_id: 'tool-response',
    name: 'ask_selected_agent', call_id: 'call-1', arguments: '{"message":"check"}' }));
  await receive('tool_call');
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'extra', status: 'completed', output: [] } }));
  assert.match((await receive('error')).message, /終態/);
  client.close();
});

test('ADK handles interruption before a response exists', async t => {
  const { client, receive, received, upstream } = await setup(t, 'auto-live', false, undefined, 'ready', 'adk');
  for (let turn = 0; turn < 2; turn++) {
    if (turn) client.send(JSON.stringify({ type: 'interrupt' }));
    client.send(JSON.stringify({ type: 'start' }));
    await receive('recording');
    client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
    client.send(JSON.stringify({ type: 'end' }));
  }
  await waitForReceived(received, 'input_audio_buffer.commit', 2);
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'new' } }));
  assert.equal((await receive('waiting')).outputId, 'new');
  upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'new', delta: 'AAE=' }));
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'new', status: 'completed' } }));
  assert.equal((await receive('audio')).outputId, 'new');
  assert.equal((await receive('done')).outputId, 'new');
  client.close();
});

test('ADK server VAD defers a tool continuation until the current reply ends', async t => {
  const { client, receive, received, upstream } = await setup(t, 'server-vad', true, undefined, 'ready', 'adk');
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'tool-response' } }));
  await receive('waiting');
  upstream().send(JSON.stringify({
    type: 'response.function_call_arguments.done', response_id: 'tool-response',
    name: 'ask_selected_agent', call_id: 'call-1', arguments: '{"message":"check"}',
  }));
  await receive('tool_call');
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'tool-response', status: 'completed' } }));
  await receive('done');
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'new' } }));
  await receive('waiting');
  client.send(JSON.stringify({ type: 'tool_result', callId: 'call-1', output: '{"status":"completed"}' }));
  await waitForReceived(received, 'conversation.item.create');
  assert.equal(received.filter(event => event.type === 'response.create').length, 0);
  upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'new', delta: 'AAE=' }));
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'new', status: 'completed' } }));
  await receive('done');
  await waitForReceived(received, 'response.create');
  client.close();
});

test('ADK sessions remain isolated and upstream errors are reported', async t => {
  const { client: first, receive: firstReceive, servicePort, upstream } =
    await setup(t, 'auto-live', false, undefined, 'ready', 'adk');
  const firstUpstream = upstream();
  const second = new WebSocket(`ws://127.0.0.1:${servicePort}/voice`, {
    headers: { Authorization: `Bearer ${'s'.repeat(32)}` },
  });
  const secondReceive = events(second);
  await once(second, 'open');
  await secondReceive('ready');
  const secondUpstream = upstream();
  firstUpstream.send(JSON.stringify({ type: 'response.created', response: { id: 'same-id' } }));
  secondUpstream.send(JSON.stringify({ type: 'response.created', response: { id: 'same-id' } }));
  assert.equal((await firstReceive('waiting')).outputId, 'same-id');
  assert.equal((await secondReceive('waiting')).outputId, 'same-id');
  firstUpstream.send(JSON.stringify({ type: 'error' }));
  assert.match((await firstReceive('error')).message, /服務/);
  secondUpstream.send(JSON.stringify({ type: 'response.audio.delta', response_id: 'same-id', delta: 'AAE=' }));
  secondUpstream.send(JSON.stringify({ type: 'response.done', response: { id: 'same-id', status: 'completed' } }));
  assert.equal((await secondReceive('audio')).outputId, 'same-id');
  assert.equal((await secondReceive('done')).outputId, 'same-id');
  second.close();
  first.close();
});

test('ADK reports setup failures and rejects stale tool calls', async t => {
  const failed = await setup(t, 'server-vad', false, { turn_detection: null }, 'error', 'adk');
  assert.match(failed.ready.message, /未確認自動語音偵測/);
  const { client, receive, received, upstream } = await setup(t, 'auto-live', true, undefined, 'ready', 'adk');
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'old' } }));
  await receive('waiting');
  client.send(JSON.stringify({ type: 'interrupt' }));
  await receive('interrupted');
  upstream().send(JSON.stringify({
    type: 'response.function_call_arguments.done', response_id: 'old',
    name: 'ask_selected_agent', call_id: 'late-call', arguments: '{"message":"check"}',
  }));
  await waitForReceived(received, 'conversation.item.create');
  const result = received.find(event => event.type === 'conversation.item.create');
  assert.equal(result.item.call_id, 'late-call');
  assert.equal(JSON.parse(result.item.output).status, 'cancelled');
  assert.equal(receive.pending('tool_call'), 0);
  client.close();
});

test('agent instructions are passed to the live session', async t => {
  const { client, received } = await setup(t, 'auto-live');
  const instructions = received.find(event => event.type === 'session.update').session.instructions;
  assert.match(instructions, /Traditional Chinese.*Taiwanese Mandarin/);
  client.close();
});

for (const profile of ['auto-live', 'server-vad']) {
  test(`${profile}: interrupted audio is discarded while the next response proceeds`, async t => {
    const { client, receive, received, upstream } = await setup(t, profile);
    const configuration = received.find(event => event.type === 'session.update');
    if (profile === 'server-vad') {
      assert.deepEqual(configuration.session.turn_detection, { type: 'server_vad', silence_duration_ms: 500 });
      client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
      upstream().send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
    } else {
      client.send(JSON.stringify({ type: 'start' }));
      await receive('recording');
      client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
      client.send(JSON.stringify({ type: 'end' }));
      await waitForReceived(received, 'input_audio_buffer.commit');
    }
    upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'old' } }));
    assert.equal((await receive('waiting')).outputId, 'old');
    upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'old', delta: 'AAE=' }));
    assert.equal((await receive('audio')).outputId, 'old');
    client.send(JSON.stringify({ type: 'interrupt' }));
    assert.equal((await receive('interrupted')).outputId, 'old');
    if (profile === 'server-vad') {
      client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
      upstream().send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
    } else {
      client.send(JSON.stringify({ type: 'start' }));
      await receive('recording');
      client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
      client.send(JSON.stringify({ type: 'end' }));
      await waitForReceived(received, 'input_audio_buffer.commit', 2);
    }
    upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'new' } }));
    assert.equal((await receive('waiting')).outputId, 'new');
    upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'old', delta: 'AAE=' }));
    upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'old', status: 'completed' } }));
    upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'old', delta: 'AAE=' }));
    upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'new', delta: 'AAE=' }));
    upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'new', status: 'completed' } }));
    assert.equal((await receive('done')).outputId, 'old');
    assert.equal((await receive('audio')).outputId, 'new');
    assert.equal((await receive('done')).outputId, 'new');
    assert.equal(receive.pending('audio'), 0);
    client.close();
  });
}

test('server VAD reports one interruption when the old response is cancelled by speech', async t => {
  const { client, receive, upstream } = await setup(t, 'server-vad');
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'old' } }));
  await receive('waiting');
  upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'old', delta: 'AAE=' }));
  await receive('audio');
  upstream().send(JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
  assert.equal((await receive('interrupted')).outputId, 'old');
  upstream().send(JSON.stringify({
    type: 'response.done',
    response: { id: 'old', status: 'cancelled', status_details: { reason: 'turn_detected' } },
  }));
  assert.equal((await receive('done')).interrupted, true);
  assert.equal(receive.pending('interrupted'), 0);
  upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'old', delta: 'AAE=' }));
  upstream().send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'new' } }));
  assert.equal((await receive('waiting')).outputId, 'new');
  upstream().send(JSON.stringify({ type: 'response.output_audio.delta', response_id: 'new', delta: 'AAI=' }));
  assert.equal((await receive('audio')).outputId, 'new');
  assert.equal(receive.pending('audio'), 0);
  client.close();
});

test('live mode discards a response created after the user interrupts', async t => {
  const { client, receive, upstream } = await setup(t, 'auto-live');
  client.send(JSON.stringify({ type: 'start' }));
  await receive('recording');
  client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
  client.send(JSON.stringify({ type: 'end' }));
  client.send(JSON.stringify({ type: 'interrupt' }));
  client.send(JSON.stringify({ type: 'start' }));
  await receive('recording');
  client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'old' } }));
  upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'old', delta: 'AAE=' }));
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'old', status: 'completed' } }));
  assert.equal((await receive('done')).outputId, 'old');
  client.send(JSON.stringify({ type: 'end' }));
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'new' } }));
  assert.equal((await receive('waiting')).outputId, 'new');
  assert.equal(receive.pending('audio'), 0);
  client.close();
});

test('a cancelled response that was never created does not discard the next response', async t => {
  const { client, receive, upstream } = await setup(t, 'auto-live');
  client.send(JSON.stringify({ type: 'start' }));
  await receive('recording');
  client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
  client.send(JSON.stringify({ type: 'end' }));
  client.send(JSON.stringify({ type: 'interrupt' }));
  client.send(JSON.stringify({ type: 'start' }));
  await receive('recording');
  client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
  client.send(JSON.stringify({ type: 'end' }));
  await new Promise(resolve => setTimeout(resolve, 20));
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'new' } }));
  assert.equal((await receive('waiting')).outputId, 'new');
  upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'new', delta: 'AAE=' }));
  assert.equal((await receive('audio')).outputId, 'new');
  client.close();
});

test('rapid interruptions do not accumulate discarded future responses', async t => {
  const { client, receive, upstream } = await setup(t, 'auto-live');
  for (let turn = 0; turn < 3; turn++) {
    if (turn) client.send(JSON.stringify({ type: 'interrupt' }));
    client.send(JSON.stringify({ type: 'start' }));
    await receive('recording');
    client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
    client.send(JSON.stringify({ type: 'end' }));
  }
  await new Promise(resolve => setTimeout(resolve, 20));
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'empty-1', status: 'completed', output: [] } }));
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'empty-2', status: 'completed', output: [] } }));
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'latest' } }));
  assert.equal((await receive('waiting')).outputId, 'latest');
  upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'latest', delta: 'AAE=' }));
  assert.equal((await receive('audio')).outputId, 'latest');
  assert.equal(receive.pending('error'), 0);
  client.close();
});

test('auto-live tolerates an extra empty terminal event when interruption starts', async t => {
  const { client, receive, received, upstream } = await setup(t, 'auto-live');
  client.send(JSON.stringify({ type: 'start' }));
  await receive('recording');
  client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
  client.send(JSON.stringify({ type: 'end' }));
  await waitForReceived(received, 'input_audio_buffer.commit');
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'old' } }));
  await receive('waiting');
  client.send(JSON.stringify({ type: 'interrupt' }));
  await receive('interrupted');
  client.send(JSON.stringify({ type: 'start' }));
  await receive('recording');
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'old', status: 'completed', output: [] } }));
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'extra', status: 'completed', output: [] } }));
  client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
  client.send(JSON.stringify({ type: 'end' }));
  await waitForReceived(received, 'input_audio_buffer.commit', 2);
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'new' } }));
  assert.equal((await receive('waiting')).outputId, 'new');
  upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'new', delta: 'AAE=' }));
  assert.equal((await receive('audio')).outputId, 'new');
  assert.equal(receive.pending('error'), 0);
  client.close();
});

test('auto-live rejects an unmatched failed terminal event during interruption', async t => {
  const { client, receive, upstream } = await setup(t, 'auto-live');
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'old' } }));
  await receive('waiting');
  client.send(JSON.stringify({ type: 'interrupt' }));
  await receive('interrupted');
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'unknown', status: 'failed', output: [] } }));
  assert.match((await receive('error')).message, /終態/);
  client.close();
});

test('live mode fails explicitly when audio cannot be matched to a response', async t => {
  const { client, receive, upstream } = await setup(t, 'auto-live');
  upstream().send(JSON.stringify({ type: 'response.audio.delta', delta: 'AAE=' }));
  assert.match((await receive('error')).message, /識別/);
  client.close();
});

test('server VAD requires confirmation that the requested detection settings took effect', async t => {
  const { ready, client } = await setup(t, 'server-vad', false, { turn_detection: null }, 'error');
  assert.match(ready.message, /未確認自動語音偵測/);
  client.close();
});

for (const profile of ['auto-live', 'server-vad']) {
  test(`${profile}: model tool call is returned with the original call id`, async t => {
    const { client, receive, received, upstream } = await setup(t, profile, true);
    const configuration = received.find(event => event.type === 'session.update');
    const tool = configuration.session.tools[0];
    const definition = profile === 'auto-live' ? tool : tool.function;
    assert.equal(tool.type, 'function');
    assert.equal(definition.name, 'ask_selected_agent');
    assert.equal(definition.parameters.type, 'object');
    assert.equal(definition.parameters.properties.message.type, 'string');
    assert.deepEqual(definition.parameters.required, ['message']);
    if (profile === 'server-vad') {
      assert.equal(tool.name, undefined);
      assert.deepEqual(configuration.session.turn_detection, { type: 'server_vad', silence_duration_ms: 500 });
      client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
      await waitForReceived(received, 'input_audio_buffer.append');
      upstream().send(JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
      upstream().send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
      upstream().send(JSON.stringify({ type: 'input_audio_buffer.committed' }));
    } else {
      assert.equal(tool.function, undefined);
      assert.equal(configuration.session.audio.input.turn_detection, null);
      client.send(JSON.stringify({ type: 'start' }));
      await receive('recording');
      client.send(JSON.stringify({ type: 'audio', audio: 'AAE=' }));
      client.send(JSON.stringify({ type: 'end' }));
      await waitForReceived(received, 'input_audio_buffer.commit');
    }
    await receive('user_turn');
    assert.equal(received.filter(event => event.type === 'input_audio_buffer.commit').length, profile === 'server-vad' ? 0 : 1);
    assert.equal(received.filter(event => event.type === 'response.create').length, 0);
    upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'tool-response' } }));
    await receive('waiting');
    const call = {
      type: 'response.function_call_arguments.done', response_id: 'tool-response',
      name: 'ask_selected_agent', call_id: 'call-1', arguments: JSON.stringify({ message: 'check' }),
    };
    upstream().send(JSON.stringify(call));
    upstream().send(JSON.stringify(call));
    assert.deepEqual(await receive('tool_call'), { type: 'tool_call', callId: 'call-1', message: 'check' });
    upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'tool-response', status: 'completed' } }));
    await receive('done');
    client.send(JSON.stringify({ type: 'tool_result', callId: 'call-1', output: '{"status":"completed"}' }));
    await new Promise(resolve => setTimeout(resolve, 50));
    const result = received.find(event => event.type === 'conversation.item.create');
    assert.equal(result.item.call_id, 'call-1');
    assert.equal(result.item.output, '{"status":"completed"}');
    assert.equal(received.filter(event => event.type === 'response.create').length, profile === 'server-vad' ? 1 : 0);
    if (profile === 'server-vad') {
      const continuation = received.findIndex(event => event.type === 'response.create');
      assert.ok(continuation > received.findIndex(event => event.type === 'conversation.item.create'));
      const ids = received.map(event => event.event_id);
      assert.ok(ids.every(id => typeof id === 'string' && id.length > 0));
      assert.equal(new Set(ids).size, ids.length);
      upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'answer' } }));
      await receive('waiting');
      upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'answer', event_id: 'audio-1', delta: 'AAE=' }));
      upstream().send(JSON.stringify({ type: 'response.output_audio.delta', response_id: 'answer', event_id: 'audio-2', delta: 'AAI=' }));
      upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'answer', status: 'completed' } }));
      assert.equal((await receive('audio')).audio, 'AAE=');
      assert.equal((await receive('audio')).audio, 'AAI=');
      assert.equal((await receive('done')).outputId, 'answer');
    }
    assert.equal(receive.pending('tool_call'), 0);
    client.close();
  });
}

test('server VAD postpones tool continuation while a new reply is active', async t => {
  const { client, receive, received, upstream } = await setup(t, 'server-vad', true);
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'tool-response' } }));
  await receive('waiting');
  upstream().send(JSON.stringify({
    type: 'response.function_call_arguments.done', response_id: 'tool-response',
    name: 'ask_selected_agent', call_id: 'call-1', arguments: '{"message":"check"}',
  }));
  await receive('tool_call');
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'tool-response', status: 'completed' } }));
  await receive('done');
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'new' } }));
  await receive('waiting');
  client.send(JSON.stringify({ type: 'tool_result', callId: 'call-1', output: '{"status":"completed"}' }));
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(received.filter(event => event.type === 'response.create').length, 0);
  upstream().send(JSON.stringify({ type: 'response.audio.delta', response_id: 'new', delta: 'AAE=' }));
  await receive('audio');
  upstream().send(JSON.stringify({ type: 'response.done', response: { id: 'new', status: 'completed' } }));
  await receive('done');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(received.filter(event => event.type === 'response.create').length, 1);
  client.close();
});

test('unregistered and malformed tool calls fail rather than executing', async t => {
  const { client, receive, upstream } = await setup(t, 'auto-live', true);
  upstream().send(JSON.stringify({ type: 'response.function_call_arguments.done', name: 'other', call_id: 'call', arguments: '{}' }));
  assert.match((await receive('error')).message, /工具呼叫/);
  client.close();
});

test('a late tool call from an interrupted response is not dispatched', async t => {
  const { client, receive, received, upstream } = await setup(t, 'auto-live', true);
  upstream().send(JSON.stringify({ type: 'response.created', response: { id: 'old' } }));
  await receive('waiting');
  client.send(JSON.stringify({ type: 'interrupt' }));
  await receive('interrupted');
  upstream().send(JSON.stringify({
    type: 'response.function_call_arguments.done', response_id: 'old',
    name: 'ask_selected_agent', call_id: 'late-call', arguments: '{"message":"check"}',
  }));
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(receive.pending('tool_call'), 0);
  const result = received.find(event => event.type === 'conversation.item.create');
  assert.equal(result.item.call_id, 'late-call');
  assert.equal(JSON.parse(result.item.output).status, 'cancelled');
  client.close();
});
