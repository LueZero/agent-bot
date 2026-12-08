import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import { buildAgentsRouter } from '../src/routes/agents.ts';
import { catalogError } from '../src/orchestrator/agent-registry.ts';

test('list and detail expose display metadata, not private runner configuration', async t => {
  const display = { id: 'fixture', name: 'Inspector', description: 'Inspect reports', model: 'test-model', provider: 'test-provider', thinkingLevel: 'off', contextWindow: 16384 };
  const agent = { ...display, endpoint: 'http://runner.invalid', baseUrl: 'http://model.invalid', apiKey: 'fixture-only', unknownPrivateField: true };
  const app = express();
  app.use((req, _res, next) => { req.auth = { userId: 'fixture', roles: req.get('x-test-role') === 'admin' ? ['admin'] : [] }; next(); });
  app.use('/api/agents', buildAgentsRouter({ list: () => [agent], get: id => id === agent.id ? agent : undefined }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  for (const role of ['member', 'admin']) {
    const expected = role === 'admin' ? { ...display, endpoint: agent.endpoint } : display;
    for (const [suffix, payload] of [['', [expected]], ['/fixture', expected]]) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/agents${suffix}`, { headers: { 'x-test-role': role } });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), payload);
    }
  }
});

test('a malformed catalog skill is rejected before it can break discovery for other agents', () => {
  assert.match(catalogError({ a2a: { skills: [null] } }), /a2a.skills/);
  assert.match(catalogError({ a2a: { skills: [{ id: 'inspect', name: 'Inspect', description: 'Inspect readings.', examples: [{}] }] } }), /examples/);
});
