import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { once } from 'node:events';
import { buildSessionObservationRouter, observeOwnedSession } from '../src/workspace/session-observation.ts';

async function listen(t, app) {
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}
const view = (state = 'idle') => ({ version: 1, observedAt: Date.now(), availability: 'available', state, loaded: true,
  activeRun: state === 'idle' ? null : { runId: 'actual-run', kind: 'prompt', deadlineAt: Date.now() + 60000 },
  model: { id: 'actual-model', provider: 'test', name: 'Actual', contextWindow: 4096 }, thinkingLevel: 'off',
  capabilities: { resolved: true, tools: [{ name: 'read', description: 'Actual tool', parameters: { type: 'object' } }] },
  queues: { supported: true, scope: 'user', steering: ['user input'], followUp: [] }, privateConfiguration: 'must not forward',
});

test('owned runtime and bounded batch use actual Runner state without creating, prompting, or exposing foreign Sessions', async t => {
  const calls = [], target = express(); let state = 'running';
  target.get('/sessions/:id/runtime', (req, res) => { calls.push(req.method + ' ' + req.path); res.json(view(state)); });
  const endpoint = await listen(t, target);
  const rows = [{ sessionId: 'one', agentId: 'main', userId: 'alice', mode: 'direct', status: 'active', agentEndpoint: endpoint },
    { sessionId: 'child', agentId: 'worker', userId: 'alice', mode: 'delegated', status: 'active', agentEndpoint: endpoint },
    { sessionId: 'foreign', agentId: 'main', userId: 'bob', mode: 'direct', status: 'active', agentEndpoint: endpoint }];
  const store = { getByAgent: (id, agent) => rows.find(row => row.sessionId === id && row.agentId === agent), pendingSessionRuns: async () => [] };
  const app = express(); app.use(express.json()); app.use((req, _res, next) => { req.auth = { userId: 'alice' }; next(); }); app.use(buildSessionObservationRouter(store));
  const url = await listen(t, app);
  const response = await fetch(url + '/one/runtime?agentId=main'); const actual = await response.json();
  assert.equal(response.headers.get('cache-control'), 'no-store'); assert.equal(actual.activeRun.runId, 'actual-run');
  assert.equal(actual.model.id, 'actual-model'); assert.equal(actual.capabilities.tools[0].name, 'read'); assert.equal(actual.privateConfiguration, undefined);
  assert.equal(actual.controls.prompt, false); assert.equal(actual.controls.steer, true);
  const child = await (await fetch(url + '/child/runtime?agentId=worker')).json(); assert.equal(child.readOnly, true); assert.ok(Object.values(child.controls).every(value => !value));
  const batch = sessions => fetch(url + '/runtime', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessions }) });
  const before = calls.length;
  assert.equal((await batch([{ sessionId: 'one', agentId: 'main' }, { sessionId: 'foreign', agentId: 'main' }])).status, 404);
  assert.equal(calls.length, before, 'reject whole foreign batch before probing targets');
  assert.equal((await batch(Array(33).fill({ sessionId: 'one', agentId: 'main' }))).status, 400);
  assert.equal((await fetch(url + '/foreign/runtime?agentId=main')).status, 404);
  state = 'cancelling'; const cancelling = await observeOwnedSession(store, rows[0]); assert.equal(cancelling.controls.prompt, false); assert.equal(cancelling.controls.steer, false);
  rows[0].status = 'deleting'; const closed = await observeOwnedSession(store, rows[0]); assert.equal(closed.controls.prompt, false); assert.equal(calls.length, before + 1);
  assert.ok(calls.every(call => call.startsWith('GET ')));
});

test('unconfirmed Run outcomes remain locked; old Runner compatibility never fabricates tool capabilities', async t => {
  const target = express(); let legacy = false, terminal = false;
  target.get('/sessions/:id/runtime', (_req, res) => legacy ? res.sendStatus(404) : res.json(view()));
  target.get('/sessions/:id', (_req, res) => res.json({ userId: 'alice', busy: false }));
  target.get('/sessions/:id/runs/:runId', (_req, res) => res.json({ status: terminal ? 'interrupted' : 'cancelling' }));
  const endpoint = await listen(t, target);
  const session = { sessionId: 'pending', agentId: 'main', userId: 'alice', mode: 'direct', status: 'active', agentEndpoint: endpoint };
  const pending = [{ runId: 'uncertain-run', status: 'running', kind: 'prompt', deadlineAt: 123 }];
  const store = { pendingSessionRuns: async () => pending };
  let actual = await observeOwnedSession(store, session);
  assert.equal(actual.state, 'unknown'); assert.equal(actual.activeRun.runId, 'uncertain-run'); assert.equal(actual.controls.prompt, false); assert.equal(actual.controls.abort, true);
  pending.push({ runId: 'another-interrupted-run', status: 'running', kind: 'prompt', deadlineAt: 123 });
  terminal = true; actual = await observeOwnedSession(store, session); assert.equal(actual.state, 'idle', 'multiple stale ledger entries must not keep a confirmed idle Runner busy'); assert.equal(actual.activeRun, null); assert.equal(actual.controls.prompt, true);
  legacy = true; actual = await observeOwnedSession(store, session); assert.equal(actual.state, 'idle'); assert.equal(actual.availability, 'unsupported'); assert.equal(actual.capabilities.resolved, false); assert.deepEqual(actual.capabilities.tools, []);
  session.agentEndpoint = 'http://127.0.0.1:1'; actual = await observeOwnedSession(store, session); assert.equal(actual.state, 'unknown'); assert.equal(actual.controls.prompt, false);
  const broken = await observeOwnedSession({ pendingSessionRuns: async () => { throw Error('Unreadable Run ledger'); } }, session);
  assert.equal(broken.state, 'unknown'); assert.equal(broken.controls.prompt, false);
});

test('remote delegated children show origin Run completion without elevating their cleanup grant', async () => {
  const child = { sessionId: 'child', agentId: 'worker', userId: 'alice', mode: 'delegated', status: 'active', a2aCleanup: { managementUrl: 'http://127.0.0.1:1' } };
  const done = await observeOwnedSession({ pendingSessionRuns: async () => [] }, child);
  assert.equal(done.state, 'idle'); assert.equal(done.capabilities.resolved, false); assert.ok(Object.values(done.controls).every(value => !value));
  const unknown = await observeOwnedSession({ pendingSessionRuns: async () => [{ runId: 'child-run' }] }, child);
  assert.equal(unknown.state, 'unknown'); assert.equal(unknown.activeRun.runId, 'child-run'); assert.ok(Object.values(unknown.controls).every(value => !value));
});

test('selected Session pending Runs are derived from the existing ledger and filtered by target Agent', async () => {
  const { SessionStore } = await import('../src/session/session-store.ts');
  const store = new SessionStore();
  await store.recordRun('observation-ledger', 'main-run', { agentId: 'main', status: 'running' });
  await store.recordRun('observation-ledger', 'worker-run', { toAgentId: 'worker', status: 'running' });
  assert.deepEqual((await store.pendingSessionRuns('observation-ledger', 'main')).map(run => run.runId), ['main-run']);
  assert.deepEqual((await store.pendingSessionRuns('observation-ledger', 'worker')).map(run => run.runId), ['worker-run']);
  await store.finishRun('observation-ledger', 'main-run', { status: 'done' });
  assert.deepEqual(await store.pendingSessionRuns('observation-ledger', 'main'), []);
  await assert.rejects(store.pendingSessionRuns('../foreign', 'main'));
});
