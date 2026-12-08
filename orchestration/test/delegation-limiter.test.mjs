import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';

test('A2A admission enforces source maxParallel and one run per child session', async () => {
  process.env.A2A_SHARED_SECRET = 'test-a2a-shared-secret';
  process.env.DELEGATION_CAPABILITY_SECRET = 'test-delegation-capability-secret';
  const { issueDelegationCapability } = await import('../src/orchestrator/delegation-capability.ts');
  const { buildA2ARouter } = await import('../src/routes/a2a.ts');
  const express = (await import('express')).default;

  const { startDelegation } = await import('./helpers/a2a-client.mjs');
  const enterWaiters = new Map();
  const finishers = new Map();
  const entered = agentId => new Promise(resolve => enterWaiters.set(agentId, resolve));
  const a2aRouter = {
    callStream(req, send, signal) {
      send({ type: 'delegation_start' });
      return new Promise(resolve => {
        finishers.set(req.toAgentId, () => {
          send({ type: 'delegation_end' });
          resolve({ status: 'done' });
        });
        signal?.addEventListener('abort', () => resolve({ status: 'error', errorCode: 'CANCELLED' }), { once: true });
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
  const base = `http://127.0.0.1:${server.address().port}`;

  const token = issueDelegationCapability({ sessionId: 'root', agentId: 'main', userId: 'user-1' }, 60_000);
  const call = (toAgentId, signal) => startDelegation(base, {
    fromAgentId: 'main', fromSessionId: 'root', toAgentId, prompt: 'task',
  }, { 'X-Delegation-Capability': token }, signal);
  const start = async (toAgentId, init) => {
    const ready = entered(toAgentId);
    const task = await call(toAgentId, init);
    await ready;
    return task;
  };

  try {
    const alpha = await start('alpha');
    const betaAbort = new AbortController();
    const beta = await start('beta', betaAbort.signal);

    const sameChild = await (await call('alpha')).done;
    assert.match(sameChild.statusText, /DELEGATION_IN_PROGRESS/);

    const overLimit = await (await call('gamma')).done;
    assert.match(overLimit.statusText, /DELEGATION_LIMIT/);

    finishers.get('alpha')();
    assert.equal((await alpha.done).state, 3);
    const gamma = await start('gamma');

    // A disconnected caller must release its slot so the same target can run again.
    betaAbort.abort();
    await assert.rejects(beta.done, { name: 'AbortError' });
    let retry;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const ready = entered('beta');
      retry = await call('beta');
      const started = await Promise.race([
        ready.then(() => true),
        retry.done.then(() => false),
      ]);
      if (started) {
        await ready;
        break;
      }
      const failed = await retry.done;
      assert.match(failed.statusText, /DELEGATION_IN_PROGRESS|DELEGATION_LIMIT/);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(retry);

    finishers.get('beta')();
    finishers.get('gamma')();
    await Promise.all([retry.done, gamma.done]);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('A2A cancellation aborts the active delegated Run and releases admission', async t => {
  process.env.A2A_SHARED_SECRET = 'test-a2a-shared-secret';
  process.env.DELEGATION_CAPABILITY_SECRET = 'test-delegation-capability-secret';
  const { issueDelegationCapability } = await import('../src/orchestrator/delegation-capability.ts');
  const { buildA2ARouter } = await import('../src/routes/a2a.ts');
  const { startDelegation, delegationEvents } = await import('./helpers/a2a-client.mjs');
  const express = (await import('express')).default;
  const events = new EventEmitter();
  let dispatches = 0;
  const router = {
    callStream(_request, emit, signal) {
      dispatches += 1;
      emit({ type: 'delegation_start' });
      if (dispatches === 1) {
        return new Promise(resolve => signal.addEventListener('abort', () => {
          events.emit('downstreamAborted');
          emit({ type: 'delegation_error', code: 'CANCELLED', message: 'cancelled' });
          resolve({ status: 'error', errorCode: 'CANCELLED' });
        }, { once: true }));
      }
      emit({ type: 'delegation_end', result: 'completed' });
      return Promise.resolve({ status: 'done' });
    },
  };
  const registry = {
    get: id => id === 'main' ? { id, delegation: { enabled: true, maxParallel: 1 } } : { id },
    getA2A: id => id === 'alpha' ? { id, endpoint: 'http://unused' } : undefined,
  };
  const sessionStore = {
    getByAgent: () => ({ mode: 'direct', userId: 'user-1', status: 'active' }),
    get: () => undefined,
  };
  const app = express();
  app.use(express.json());
  app.use('/a2a', buildA2ARouter(router, registry, sessionStore));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const grant = { sessionId: 'root', agentId: 'main', userId: 'user-1', runId: 'parent-run' };
  const token = issueDelegationCapability(grant, 60_000);
  const call = signal => startDelegation(base, {
    fromAgentId: 'main', fromSessionId: 'root', toAgentId: 'alpha', prompt: 'task', parentRunId: grant.runId,
  }, { 'X-Delegation-Capability': token }, signal);

  const controller = new AbortController();
  const aborted = once(events, 'downstreamAborted');
  const pending = await call(controller.signal);
  for (const owner of [{ ...grant, sessionId: 'other-conversation' }, { ...grant, runId: 'next-turn' }]) {
    const response = await fetch(`${base}/a2a/delegations/${pending.runId}/cancel`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Delegation-Capability': issueDelegationCapability(owner, 60_000) },
      body: JSON.stringify({ fromSessionId: grant.sessionId }),
    });
    assert.equal(response.status, 403);
  }
  const cancelled = assert.rejects(pending.done, { name: 'AbortError' });
  controller.abort();
  await Promise.all([cancelled, aborted]);
  const retried = await (await call(AbortSignal.timeout(2000))).done;
  assert.equal(retried.state, 3);
  assert.ok(delegationEvents(retried).some(event => event.type === 'delegation_end'));
  assert.equal(dispatches, 2);
});
