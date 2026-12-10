import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { once } from 'node:events';

process.env.A2A_SHARED_SECRET ??= 'session-grant-contract-fixture';

test('Session discovery rejects untrusted endpoints and incompatible authentication before dispatch', async t => {
  const { resolveSessionBinding, SESSION_EXTENSION } = await import('../src/a2a/session-client.ts');
  let interfaceUrl;
  let managementUrl;
  let credential = 'X-A2A-Secret';
  let requiredScheme = 'agentService';
  const app = express();
  app.get('/card', (_req, res) => res.json({
    name: 'External Agent', description: 'Text service', version: '1',
    supportedInterfaces: [{ url: interfaceUrl, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }],
    capabilities: {
      streaming: true,
      extensions: [{ uri: SESSION_EXTENSION, required: false, params: {
        profile: 'agent-bot-session-v1', baseUrl: managementUrl, agentId: 'target',
      } }],
    },
    securitySchemes: { agentService: { apiKeySecurityScheme: { location: 'header', name: credential } } },
    securityRequirements: [{ schemes: { [requiredScheme]: { list: [] } } }],
    defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'], skills: [],
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const agent = { id: 'alias', a2a: { cardUrl: `${base}/card` } };
  interfaceUrl = `${base}/a2a/protocol`;
  managementUrl = `${base}/a2a/session/v1`;
  const valid = await resolveSessionBinding(agent, 'context', AbortSignal.timeout(3000));
  assert.equal(valid.interfaceUrl, interfaceUrl);
  assert.equal(valid.managementUrl, managementUrl);
  assert.equal(valid.agentId, 'target');
  managementUrl = 'https://other.example/session';
  await assert.rejects(resolveSessionBinding(agent, 'context', AbortSignal.timeout(3000)), /outside the configured Agent Card origin/);
  managementUrl = `${base}/a2a/session/v1`;
  interfaceUrl = 'https://other.example/protocol';
  await assert.rejects(resolveSessionBinding(agent, 'context', AbortSignal.timeout(3000)), /outside the configured Agent Card origin/);
  interfaceUrl = `${base}/a2a/protocol`;
  requiredScheme = 'undeclaredScheme';
  await assert.rejects(resolveSessionBinding(agent, 'context', AbortSignal.timeout(3000)), /authentication scheme is not supported/);
  requiredScheme = 'agentService';
  credential = 'Authorization';
  await assert.rejects(resolveSessionBinding(agent, 'context', AbortSignal.timeout(3000)), /authentication scheme is not supported/);
});

test('the Runner validates the managed grant signed by the central Orchestrator', async () => {
  const { sessionGrant } = await import('../src/a2a/session-client.ts');
  const { verifyGrant } = await import('../container/runner/src/a2a/sessions.ts');
  const binding = { agentId: 'target', contextId: 'context' };
  const token = sessionGrant(binding, 'alice', 'delete');
  const grant = verifyGrant(token, 'target', 'delete');
  assert.equal(grant.subject, 'alice');
  assert.equal(grant.contextId, 'context');
  assert.throws(() => verifyGrant(token, 'different', 'delete'), /SESSION_GRANT_INVALID/);
  assert.throws(() => verifyGrant(token, 'target', 'send'), /SESSION_GRANT_INVALID/);
  assert.throws(() => verifyGrant(`${token}corrupted`, 'target', 'delete'), /SESSION_GRANT_INVALID/);
});
