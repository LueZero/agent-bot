import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { once } from 'node:events';

test('Session discovery rejects untrusted endpoints and incompatible authentication before dispatch', async t => {
  const { resolveSessionBinding, SESSION_EXTENSION } = await import('../src/a2a/session-client.ts');
  let interfaceUrl;
  let managementUrl;
  let credential = 'X-A2A-Secret';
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
    securitySchemes: { runnerService: { apiKeySecurityScheme: { location: 'header', name: credential } } },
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
  assert.equal(valid.agentId, 'target');
  managementUrl = 'https://other.example/session';
  await assert.rejects(resolveSessionBinding(agent, 'context', AbortSignal.timeout(3000)), /outside the configured Agent Card origin/);
  managementUrl = `${base}/a2a/session/v1`;
  interfaceUrl = 'https://other.example/protocol';
  await assert.rejects(resolveSessionBinding(agent, 'context', AbortSignal.timeout(3000)), /outside the configured Agent Card origin/);
  interfaceUrl = `${base}/a2a/protocol`;
  credential = 'Authorization';
  await assert.rejects(resolveSessionBinding(agent, 'context', AbortSignal.timeout(3000)), /authentication scheme is not supported/);
});

test('Session grants bind the issuer, subject, agent, context, operation scope and expiry', async () => {
  const { sessionGrant, verifySessionGrant, managedOwnerId } = await import('../src/a2a/session-client.ts');
  const binding = { agentId: 'target', contextId: 'context' };
  const token = sessionGrant(binding, 'alice', 'delete');
  assert.equal(verifySessionGrant(token, 'target', 'context', 'delete').subject, 'alice');
  assert.throws(() => verifySessionGrant(token, 'different', 'context', 'delete'), /does not authorize/);
  assert.throws(() => verifySessionGrant(token, 'target', 'other-context', 'delete'), /does not authorize/);
  assert.throws(() => verifySessionGrant(token, 'target', 'context', 'send'), /does not authorize/);
  assert.throws(() => verifySessionGrant(`${token}corrupted`, 'target'), /signature/);
  assert.notEqual(managedOwnerId('https://one.example', 'alice'), managedOwnerId('https://two.example', 'alice'));
});
