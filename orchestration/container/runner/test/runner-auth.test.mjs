import assert from 'node:assert/strict';
import test from 'node:test';
import { TEST_A2A_SECRET } from './helpers/test-env.mjs';

test('Runner API requires the shared service credential but leaves health public', async () => {
  const secret = TEST_A2A_SECRET;
  const { runnerAuth } = await import('../dist/middleware/runner-auth.middleware.js');
  const express = (await import('express')).default;

  const app = express();
  app.use(runnerAuth);
  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.get('/sessions/:id', (_req, res) => res.json({ sessionId: 'session' }));

  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);

    const missing = await fetch(`${baseUrl}/sessions/one`);
    assert.equal(missing.status, 401);

    const incorrect = await fetch(`${baseUrl}/sessions/one`, {
      headers: { 'X-A2A-Secret': 'wrong-secret' },
    });
    assert.equal(incorrect.status, 401);

    const unicode = await fetch(`${baseUrl}/sessions/one`, {
      headers: { 'X-A2A-Secret': 'é'.repeat(secret.length) },
    });
    assert.equal(unicode.status, 401);

    const authenticated = await fetch(`${baseUrl}/sessions/one`, {
      headers: { 'X-A2A-Secret': secret },
    });
    assert.equal(authenticated.status, 200);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
