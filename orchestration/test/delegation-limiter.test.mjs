import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';

test('A2A admission enforces source maxParallel and one run per child session', async () => {
  process.env.A2A_SHARED_SECRET = 'test-a2a-shared-secret';
  process.env.DELEGATION_CAPABILITY_SECRET = 'test-delegation-capability-secret';
  const { issueDelegationCapability } = await import('../src/orchestrator/delegation-capability.ts');
  const { buildA2ARouter } = await import('../src/routes/a2a.ts');
  const express = (await import('express')).default;

  const enterWaiters = new Map();
  const finishers = new Map();
  const entered = agentId => new Promise(resolve => enterWaiters.set(agentId, resolve));
  const a2aRouter = {
    callStream(req, send, signal) {
      send({ type: 'delegation_start' });
      return new Promise(resolve => {
        finishers.set(req.toAgentId, () => {
          send({ type: 'done' });
          resolve();
        });

        signal?.addEventListener('abort', () => resolve(), { once: true });
        enterWaiters.get(req.toAgentId)?.();
      });
    },
  };
  const registry = {
    get: id => (id === 'main' ? { id, delegation: { enabled: true, maxParallel: 2 } } : { id }),
    getA2A: id => (['alpha', 'beta', 'gamma'].includes(id) ? { id, endpoint: 'http://unused' } : undefined),
    listA2A: () => [],
  };
  const sessionStore = {
    getByAgent: () => ({ mode: 'direct', userId: 'user-1', status: 'active' }),
    get: () => undefined,
  };

  const app = express();
  app.use(express.json());
  app.use('/a2a', buildA2ARouter(a2aRouter, registry, sessionStore));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/a2a/call/stream`;

  const token = issueDelegationCapability({ sessionId: 'root', agentId: 'main', userId: 'user-1' }, 60_000);
  const call = (toAgentId, init = {}) => fetch(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Delegation-Capability': token },
    body: JSON.stringify({ fromAgentId: 'main', fromSessionId: 'root', toAgentId, prompt: 'task' }),
    ...init,
  });
  const start = async (toAgentId, init) => {
    const ready = entered(toAgentId);
    const response = await call(toAgentId, init);
    assert.equal(response.status, 200);
    await ready;
    return response;
  };

  try {
    const alpha = await start('alpha');
    const betaAbort = new AbortController();
    const beta = await start('beta', { signal: betaAbort.signal });

    const sameChild = await call('alpha');
    assert.equal(sameChild.status, 409);
    assert.equal((await sameChild.json()).code, 'DELEGATION_IN_PROGRESS');

    const overLimit = await call('gamma');
    assert.equal(overLimit.status, 429);
    assert.equal((await overLimit.json()).code, 'DELEGATION_LIMIT');

    finishers.get('alpha')();
    assert.match(await alpha.text(), /"type":"done"/);
    const gamma = await start('gamma');

    // A disconnected caller must release its slot so the same target can run again.
    betaAbort.abort();
    await beta.text().catch(() => {});
    let retry;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const ready = entered('beta');
      retry = await call('beta');
      if (retry.status === 200) {
        await ready;
        break;
      }
      await retry.text();
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(retry.status, 200);

    finishers.get('beta')();
    finishers.get('gamma')();
    await Promise.all([retry.text(), gamma.text()]);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('A2A disconnect cancels downstream work and releases admission locally and remotely', async t => {
  process.env.A2A_SHARED_SECRET = 'test-a2a-shared-secret';
  process.env.DELEGATION_CAPABILITY_SECRET = 'test-delegation-capability-secret';
  const { issueDelegationCapability } = await import('../src/orchestrator/delegation-capability.ts');
  const { A2ARouter } = await import('../src/orchestrator/a2a-router.ts');
  const { buildA2ARouter } = await import('../src/routes/a2a.ts');
  const express = (await import('express')).default;

  for (const remote of [false, true]) {
    for (const stage of ['session creation', 'prompt execution', 'stream creation', 'stream execution']) {
      await t.test(`${remote ? 'remote' : 'local'} disconnect during ${stage}`, { timeout: 10_000 }, async t => {
        const streaming = stage.startsWith('stream');
        const creating = stage.endsWith('creation');
        const servers = [];
        t.after(async () => {
          await Promise.all(servers.map(server => {
            server.closeAllConnections();
            return new Promise(resolve => server.close(resolve));
          }));
        });
        const listen = async app => {
          const server = app.listen(0, '127.0.0.1');
          servers.push(server);
          await once(server, 'listening');
          return `http://127.0.0.1:${server.address().port}`;
        };
        const events = new EventEmitter();
        const wait = event => once(events, event, { signal: AbortSignal.timeout(2000) });
        let completeNormally = false;
        let promptCount = 0;
        let abortCount = 0;
        let acknowledgeAbort;
        const runner = express();
        runner.use(express.json());
        runner.post('/sessions', (_req, res) => {
          if (!completeNormally && creating) {
            res.once('close', () => events.emit('creationClosed'));
            events.emit('entered');
          } else {
            res.json({ ok: true });
          }
        });
        runner.post(['/sessions/:id/prompt', '/sessions/:id/prompt/stream'], (_req, res) => {
          promptCount += 1;
          res.setHeader('Content-Type', 'text/event-stream');
          res.write('data: {"type":"session_start"}\n\n');
          if (completeNormally) {
            res.end('data: {"type":"text_delta","delta":"completed"}\n\ndata: {"type":"done"}\n\n');
          } else {
            res.once('close', () => events.emit('promptClosed'));
            events.emit('entered');
          }
        });
        runner.post('/sessions/:id/abort', (req, res) => {
          assert.equal(req.get('x-a2a-secret'), process.env.A2A_SHARED_SECRET);
          abortCount += 1;
          acknowledgeAbort = () => res.json({ ok: true, stopped: true });
          events.emit('abortRequested');
        });
        const endpoint = await listen(runner);
        const sessionStore = {
          getByAgent: () => ({ mode: 'direct', userId: 'user-1', status: 'active' }),
          get: () => undefined,
        };
        const makeApi = async target => {
          const registry = {
            get: id => id === 'main'
              ? { id, delegation: { enabled: true, maxParallel: 1 } }
              : { id, ...target },
            getA2A: id => id === 'alpha' ? { id, ...target } : undefined,
          };
          const router = new A2ARouter(registry, sessionStore);
          // Result-cache expiry is unrelated to HTTP cancellation; avoid five-minute TTL timers.
          router._setResult = () => {};
          const app = express();
          app.use(express.json());
          app.use('/a2a', buildA2ARouter(router, registry, sessionStore));
          return { base: await listen(app), router };
        };
        const destination = await makeApi({ endpoint });
        const source = remote
          ? await makeApi({ remoteOrchestrator: destination.base })
          : destination;
        const grant = { sessionId: 'root', agentId: 'main', userId: 'user-1' };
        const token = issueDelegationCapability(grant, 60_000);
        const body = { fromAgentId: 'main', fromSessionId: 'root', toAgentId: 'alpha', prompt: 'task' };
        const call = (signal = AbortSignal.timeout(2000)) => fetch(`${source.base}/a2a/call${streaming ? '/stream' : ''}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Delegation-Capability': token },
          body: JSON.stringify(body),
          signal,
        });

        const entered = wait('entered');
        const controller = new AbortController();
        const pending = call(controller.signal).then(response => response.text());
        const cancelled = assert.rejects(pending, { name: 'AbortError' });
        await entered;
        const downstreamClosed = wait(creating ? 'creationClosed' : 'promptClosed');
        const abortRequested = creating ? undefined : wait('abortRequested');
        controller.abort();
        await cancelled;
        await Promise.all([downstreamClosed, abortRequested]);
        assert.equal(promptCount, creating ? 0 : 1);

        if (!creating && !remote) {
          // Keep the child reserved until its cancellation request has finished.
          const busy = await call();
          assert.equal(busy.status, 409);
          assert.equal((await busy.json()).code, 'DELEGATION_IN_PROGRESS');
        }
        completeNormally = true;
        acknowledgeAbort?.();

        let retried;
        for (let attempt = 0; attempt < 50; attempt += 1) {
          const response = await call();
          const responseText = await response.text();
          if (streaming && response.status === 200) {
            const end = responseText.split('\n')
              .filter(line => line.startsWith('data: '))
              .map(line => JSON.parse(line.slice(6)))
              .find(event => event.type === 'delegation_end' && event.result === 'completed');
            retried = end ? { status: 'done', result: end.result } : { error: responseText };
          } else {
            retried = JSON.parse(responseText);
          }
          if (response.status === 200 && retried.status === 'done') break;
          // The remote hop may still be unwinding its cancelled request.
          assert.match(JSON.stringify(retried), /DELEGATION_IN_PROGRESS/);
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.equal(retried.status, 'done');
        assert.equal(retried.result, 'completed');
        assert.equal(promptCount, creating ? 1 : 2);
        assert.equal(abortCount, creating ? 0 : 1);

        const cancelledSignal = AbortSignal.abort(new Error('cancelled before dispatch'));
        const cancelledBody = { ...body, fromSessionId: 'cancelled-root' };
        const alreadyCancelled = streaming
          ? await source.router.callStream(cancelledBody, () => {}, cancelledSignal)
          : await source.router.call(cancelledBody, cancelledSignal);
        assert.equal(alreadyCancelled.status, 'error');
        assert.equal(promptCount, creating ? 1 : 2);
        assert.equal(abortCount, creating ? 0 : 1);
      });
    }
  }
});

test('sync disconnect cancels attachment upload without dispatching delegated work', { timeout: 10_000 }, async t => {
  process.env.A2A_SHARED_SECRET = 'test-a2a-shared-secret';
  process.env.DELEGATION_CAPABILITY_SECRET = 'test-delegation-capability-secret';
  const { issueDelegationCapability } = await import('../src/orchestrator/delegation-capability.ts');
  const { buildA2ARouter } = await import('../src/routes/a2a.ts');
  const express = (await import('express')).default;
  const events = new EventEmitter();
  let base;
  let dispatched = 0;
  const registry = {
    get: id => id === 'main'
      ? { id, delegation: { enabled: true, maxParallel: 1 } }
      : { id, remoteOrchestrator: base },
    getA2A: id => id === 'alpha' ? { id, remoteOrchestrator: base } : undefined,
  };
  const sessionStore = {
    getByAgent: () => ({ mode: 'direct', userId: 'user-1', status: 'active' }),
  };
  const a2aRouter = {
    async call(_req, signal) {
      assert.equal(signal.aborted, false);
      dispatched += 1;
      return { status: 'done' };
    },
  };
  const fileService = {
    async readFile() {
      return {
        buffer: Buffer.from('attachment'),
        record: { mimeType: 'text/plain', originalName: 'attachment.txt', uploadedBy: 'user-1' },
      };
    },
  };
  const app = express();
  app.use(express.json());
  app.post('/api/files/upload', (req, res) => {
    req.resume();
    res.once('close', () => events.emit('uploadClosed'));
    events.emit('uploadEntered');
  });
  app.use('/a2a', buildA2ARouter(a2aRouter, registry, sessionStore, fileService));
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  const token = issueDelegationCapability({ sessionId: 'root', agentId: 'main', userId: 'user-1' }, 60_000);
  const call = (shareFileIds, signal = AbortSignal.timeout(2000)) => fetch(`${base}/a2a/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Delegation-Capability': token },
    body: JSON.stringify({ fromAgentId: 'main', fromSessionId: 'root', toAgentId: 'alpha', prompt: 'task', shareFileIds }),
    signal,
  });

  const controller = new AbortController();
  const entered = once(events, 'uploadEntered', { signal: AbortSignal.timeout(2000) });
  const cancelled = assert.rejects(call(['file-1'], controller.signal), { name: 'AbortError' });
  await entered;
  const closed = once(events, 'uploadClosed', { signal: AbortSignal.timeout(2000) });
  controller.abort();
  await Promise.all([cancelled, closed]);
  assert.equal(dispatched, 0);

  let response;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    response = await call([]);
    if (response.status === 200) break;
    assert.equal(response.status, 409);
    await response.text();
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, 'done');
  assert.equal(dispatched, 1);
});
