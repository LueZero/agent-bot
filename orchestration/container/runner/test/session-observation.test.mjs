import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { TEST_A2A_SECRET } from './helpers/test-env.mjs';
import { observeSession, observeUserControl } from '../dist/services/session-observation.service.js';

test('runtime reads actual enabled tools and only pending user controls, without consuming SDK queues', () => {
  const steering = ['internal verification instruction', 'user input', 'user input'];
  const followUp = ['internal budget instruction', 'next task'];
  const execution = { record: { runId: 'run-1', kind: 'prompt', deadlineAt: 123, status: 'running' } };
  const entry = { agentConfig: { contextWindow: 4096 }, session: {
    model: { id: 'loaded-model', provider: 'local', name: 'Loaded', contextWindow: 65536 }, thinkingLevel: 'low',
    isStreaming: true, isCompacting: false,
    getActiveToolNames: () => ['read'], getAllTools: () => [
      { name: 'read', description: 'Read files', parameters: { type: 'object', properties: { path: { type: 'string' } } }, sourceInfo: { privatePath: '/agent-config' } },
      { name: 'delegate_agent', description: 'Disabled for this Session', parameters: {} },
    ], getSteeringMessages: () => steering, getFollowUpMessages: () => followUp,
  } };
  observeUserControl(execution, 'steer', 'user input');
  observeUserControl(execution, 'follow-up', 'next task');
  const view = observeSession(entry, execution, true);
  assert.equal(view.state, 'running'); assert.equal(view.model.contextWindow, 4096);
  assert.deepEqual(view.capabilities.tools.map(tool => tool.name), ['read']);
  assert.equal(view.capabilities.tools[0].parameters.properties.path.type, 'string');
  assert.equal('sourceInfo' in view.capabilities.tools[0], false);
  assert.deepEqual(view.queues.steering, ['user input']); assert.deepEqual(view.queues.followUp, ['next task']);
  assert.equal(steering.length, 3, 'observation must not consume pending inputs');
  steering.splice(1); followUp.splice(1);
  assert.deepEqual(observeSession(entry, execution, true).queues.steering, []);
  execution.record.status = 'cancelling'; assert.equal(observeSession(entry, execution, true).state, 'cancelling');
  assert.equal(observeSession(undefined, undefined, true).state, 'running', 'lock outlives completion notifications');
  assert.equal(observeSession(undefined, undefined, false).capabilities.resolved, false);
});

test('runtime HTTP observation neither restores an unloaded Session nor recreates a deleted one', async t => {
  const express = (await import('express')).default;
  const { createSessionRouter } = await import('../dist/routes/session.routes.js');
  const { createPromptRouter } = await import('../dist/routes/prompt.routes.js');
  const { runnerAuth } = await import('../dist/middleware/runner-auth.middleware.js');
  const { getSession, sessionCount } = await import('../dist/session-manager.js');
  const { SESSIONS_DIR } = await import('../dist/config.js');
  const id = 'observation-unloaded', directory = path.join(SESSIONS_DIR, id);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, `${id}.meta.json`), JSON.stringify({ userId: 'alice', mode: 'direct' }));
  const before = await fs.readdir(directory), count = sessionCount();
  const app = express(); app.use(runnerAuth); app.use(express.json()); app.use(createSessionRouter()); app.use(createPromptRouter({ agentConfig: {} }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const url = `http://127.0.0.1:${server.address().port}/sessions/${id}`;
  assert.equal((await fetch(url + '/runtime')).status, 401);
  const response = await fetch(url + '/runtime', { headers: { 'X-A2A-Secret': TEST_A2A_SECRET } });
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
  const view = await response.json(); assert.equal(view.loaded, false); assert.equal(view.capabilities.resolved, false);
  assert.equal((await fetch(url + '/stats', { headers: { 'X-A2A-Secret': TEST_A2A_SECRET } })).status, 404, 'metrics must not restore an unloaded Session');
  assert.equal(getSession(id), undefined); assert.equal(sessionCount(), count); assert.deepEqual(await fs.readdir(directory), before);
  assert.equal((await fetch(url, { method: 'DELETE', headers: { 'X-A2A-Secret': TEST_A2A_SECRET } })).status, 200);
  assert.equal((await fetch(url + '/runtime', { headers: { 'X-A2A-Secret': TEST_A2A_SECRET } })).status, 410);
  assert.equal(getSession(id), undefined); await assert.rejects(fs.access(directory));
});
