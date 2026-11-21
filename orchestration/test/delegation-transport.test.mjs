import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { Readable } from 'node:stream';

test('SSE rejects premature EOF and preserves split UTF-8', async () => {
  const { consumeSSE } = await import('../src/utils/sse.ts');
  await assert.rejects(consumeSSE(Readable.from(['data: {"type":"text_delta","delta":"partial"}\n\n']), () => {}), { code: 'STREAM_INCOMPLETE' });
  await assert.rejects(consumeSSE(Readable.from(['data: invalid\n\n']), () => {}), { code: 'STREAM_INVALID' });
  const buffer = Buffer.from('data: {"type":"text_delta","delta":"繁體中文"}\r\n\r\ndata: {"type":"done"}\n\n');
  const events = [];
  await consumeSSE(Readable.from([...buffer].map(byte => Buffer.from([byte]))), event => events.push(event));
  assert.equal(events[0].delta, '繁體中文');
  async function* terminalWithoutEOF() {
    yield 'data: {"type":"done"}\n\n';
    throw new Error('Parser must not wait for transport EOF after a terminal event');
  }
  await consumeSSE(terminalWithoutEOF(), () => {});
});

test('a target that resets before response headers is TARGET_UNAVAILABLE, not a broken stream', async t => {
  const net = await import('node:net');
  const { fetchWithHeaderTimeout } = await import('../src/utils/request-lifecycle.ts');
  // Mimics Docker Desktop's port proxy while the container is stopped: accept, then reset.
  const server = net.createServer(socket => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  await assert.rejects(
    fetchWithHeaderTimeout(`http://127.0.0.1:${server.address().port}/sessions/x/prompt/stream`, { method: 'POST' }, new AbortController().signal, 2000),
    error => error.code === 'TARGET_UNAVAILABLE' && !/127\.0\.0\.1/.test(error.message),
  );
});

test('local and remote incomplete streams fail instead of producing delegation_end', async t => {
  const express = (await import('express')).default;
  const { A2ARouter } = await import('../src/orchestrator/a2a-router.ts');
  const app = express();
  app.use(express.json());
  let abortedRun;
  app.post('/sessions', (_req, res) => res.json({ ok: true }));
  app.post('/sessions/:id/abort', (req, res) => {
    abortedRun = req.body.runId;
    res.json({ ok: true, stopped: true });
  });
  const stream = (_req, res) => {
    res.set('Content-Type', 'text/event-stream');
    res.end('data: {"type":"text_delta","delta":"unfinished"}\n\n');
  };
  app.post('/sessions/:id/prompt/stream', stream);
  app.post('/a2a/call/stream', stream);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const remote of [false, true]) {
      await t.test(remote ? 'remote EOF' : 'local EOF', async () => {
        const created = [];
        const agent = remote ? { id: 'main', remoteOrchestrator: base } : { id: 'main', endpoint: base };
        const router = new A2ARouter({ getA2A: () => agent }, {
          get: () => ({ userId: 'test-user' }), getByAgent: () => undefined, create: async record => created.push(record),
        });
        const events = [];
        const result = await router.callStream({ fromAgentId: 'worker', fromSessionId: 'parent', toAgentId: 'main', prompt: 'task', waitForResult: true, runId: 'test-run', traceId: 'same-trace', timeoutMs: 1000 }, event => events.push(event));
        assert.equal(result.status, 'error');
        assert.equal(result.errorCode, 'STREAM_INCOMPLETE');
        assert.equal(events.some(event => event.type === 'delegation_end'), false);
        assert.equal(created[0].mode, 'delegated');
        assert.equal(created[0].agentId, 'main');
        assert.ok(events.every(event => event.traceId === 'same-trace'));
        if (!remote) assert.equal(abortedRun, 'test-run');
      });
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('direct chat EOF, disconnect, and 404 recovery all use controlled cancellation', async t => {
  const express = (await import('express')).default;
  const { buildMessagesRouter } = await import('../src/routes/messages.ts');
  const { buildSessionsRouter } = await import('../src/routes/sessions.ts');
  const servers = [];
  const listen = async app => {
    const server = app.listen(0, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
  };
  let mode;
  let reached;
  const aborts = [];
  const prompts = [];
  let retryCalls = 0;
  const runner = express();
  runner.use(express.json());
  runner.post('/sessions/:id/prompt/stream', (req, res) => {
    prompts.push(req.body.runId);
    if (mode === 'recovery') { res.status(404).end(); return; }
    if (mode === 'retry-recovery' && retryCalls++ === 0) { res.status(404).end(); return; }
    res.set('Content-Type', 'text/event-stream');
    res.write('data: {"type":"text_delta","delta":"working"}\n\n');
    reached?.();
    if (mode === 'eof') res.end();
  });
  runner.post('/sessions', (_req, res) => {
    reached?.();
    if (mode === 'retry-recovery') res.json({ ok: true });
  });
  runner.post('/sessions/:id/prompt', (req, _res) => { prompts.push(req.body.runId); });
  runner.post('/sessions/:id/abort', (req, res) => { aborts.push(req.body.runId); res.json({ stopped: true }); });
  try {
    const runnerUrl = await listen(runner);
    const record = { sessionId: 'direct', agentId: 'main', userId: 'u1', mode: 'direct', agentEndpoint: runnerUrl };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.auth = { userId: 'u1' }; next(); });
    app.use('/api/messages', buildMessagesRouter({ get: () => record }, {}));
    app.use('/api/sessions', buildSessionsRouter({ get: () => record }));
    const base = await listen(app);
    const send = (runId, signal, deadlineAt = Date.now() + 1000) => fetch(`${base}/api/messages/send`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'direct', message: 'task', runId, deadlineAt }), signal,
    });
    await t.test('EOF is visible as an error and aborts the exact run', async () => {
      mode = 'eof';
      const response = await send('eof-run');
      assert.match(await response.text(), /"code":"STREAM_INCOMPLETE"/);
      assert.ok(aborts.includes('eof-run'));
    });
    await t.test('404 session recovery is bounded by the original deadline', async () => {
      mode = 'recovery';
      const response = await send('recover-run', undefined, Date.now() + 150);
      assert.match(await response.text(), /"code":"TIMEOUT"/);
      assert.equal(aborts.includes('recover-run'), false);
    });
    await t.test('browser disconnect cancels the downstream prompt', async () => {
      mode = 'hang';
      const ready = new Promise(resolve => { reached = resolve; });
      const controller = new AbortController();
      const response = await send('disconnect-run', controller.signal);
      const body = response.text().catch(() => '');
      await ready;
      controller.abort();
      await body;
      for (let i = 0; i < 50 && !aborts.includes('disconnect-run'); i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(aborts.includes('disconnect-run'));
    });
    await t.test('already expired deadlines fail before dispatch', async () => {
      const response = await send('expired-run', undefined, Date.now() - 100);
      assert.match(await response.text(), /"code":"TIMEOUT"/);
      assert.equal(aborts.includes('expired-run'), false);
      assert.equal(prompts.includes('expired-run'), false);
    });
    await t.test('retry after successful recovery retains the original deadline', async () => {
      mode = 'retry-recovery';
      const response = await send('retry-run', undefined, Date.now() + 150);
      assert.match(await response.text(), /"code":"TIMEOUT"/);
      assert.equal(retryCalls, 2);
      assert.ok(aborts.includes('retry-run'));
    });
    await t.test('legacy synchronous messages share run-scoped timeout and cancellation', async () => {
      const response = await fetch(`${base}/api/sessions/direct/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'task', runId: 'sync-run', deadlineAt: Date.now() + 150 }),
      });
      assert.equal(response.status, 502);
      const error = await response.json();
      assert.equal(error.code, 'TIMEOUT');
      assert.equal(error.stopConfirmed, true);
      assert.ok(aborts.includes('sync-run'));
    });
  } finally {
    for (const server of servers.reverse()) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
});
