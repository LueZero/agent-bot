import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import { SessionStore } from '../src/session/session-store.ts';
import { buildSessionsRouter } from '../src/routes/sessions.ts';

test('voice delegation history is linked to its chat and deleted with it', async t => {
  const deleted = [];
  let failChild = true;
  const runnerApp = express();
  runnerApp.delete('/sessions/:id', (req, res) => {
    deleted.push(req.params.id);
    if (failChild && req.params.id === 'voice-root-test~YW1z') return res.status(503).json({ error: 'unavailable' });
    res.json({ deleted: true });
  });
  const runner = runnerApp.listen(0, '127.0.0.1');
  await once(runner, 'listening');
  const endpoint = `http://127.0.0.1:${runner.address().port}`;
  const store = new SessionStore();
  await store.init();
  await store.create({ sessionId: 'voice-parent-test', agentId: 'main', userId: 'alice', agentEndpoint: endpoint });
  await store.create({
    sessionId: 'voice-root-test', agentId: 'pi-voice', userId: 'alice', mode: 'direct',
    parentSessionId: 'voice-parent-test', parentAgentId: 'main', voiceContext: true, executionContext: true,
  });
  await store.create({
    sessionId: 'voice-root-test~YW1z', agentId: 'ams', userId: 'alice', mode: 'delegated',
    parentSessionId: 'voice-root-test', parentAgentId: 'pi-voice', agentEndpoint: endpoint,
  });
  const app = express();
  app.use((req, _res, next) => { req.auth = { userId: 'alice', roles: ['user'] }; next(); });
  app.use('/api/sessions', buildSessionsRouter(store));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const item of [server, runner]) {
      item.closeAllConnections();
      await new Promise(resolve => item.close(resolve));
    }
  });
  const base = `http://127.0.0.1:${server.address().port}/api/sessions`;
  const sessions = await (await fetch(base)).json();
  assert.equal(sessions.some(session => session.sessionId === 'voice-root-test'), false);
  const child = sessions.find(session => session.sessionId === 'voice-root-test~YW1z');
  assert.equal(child.parentSessionId, 'voice-root-test');
  assert.equal(child.displayParentSessionId, 'voice-parent-test');
  assert.equal(child.displayParentAgentId, 'main');
  assert.equal((await fetch(`${base}/voice-parent-test`, { method: 'DELETE' })).status, 202);
  assert.equal(store.get('voice-root-test').status, 'deleting');
  assert.equal(store.get('voice-root-test~YW1z').status, 'deleting');
  failChild = false;
  assert.equal((await fetch(`${base}/voice-parent-test`, { method: 'DELETE' })).status, 200);
  assert.deepEqual([...new Set(deleted)].sort(), ['voice-parent-test', 'voice-root-test~YW1z']);
  assert.equal(store.get('voice-root-test'), undefined);
  assert.equal(store.get('voice-root-test~YW1z'), undefined);
});
