import { once } from 'node:events';
import { createServer } from 'node:http';
import { testPolicy } from './test-env.mjs';

export async function startA2aTestServer(t, execute) {
  const express = (await import('express')).default;
  const { policyRevision } = await import('../../dist/utils/execution-policy.js');
  const { setOrchestratorUrl } = await import('../../dist/config.js');
  const requests = [];
  const app = express();
  app.use(express.json());
  app.get('/a2a/runtime-policy', (_req, res) => res.json({
    policy: testPolicy,
    revision: policyRevision(testPolicy),
  }));
  app.post('/a2a/delegations/stream', (req, res) => {
    const envelope = req.body;
    requests.push({
      capability: req.get('X-Delegation-Capability'),
      message: { metadata: { 'urn:iotbot:delegation:v1': envelope } },
    });
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    let eventSequence = 0;
    const publish = events => {
      for (const event of events) {
        const sequenced = { ...event, eventSequence: eventSequence++ };
        res.write(`id: ${sequenced.eventSequence}\ndata: ${JSON.stringify(sequenced)}\n\n`);
      }
    };
    const complete = () => {
      if (!res.writableEnded) res.end();
    };
    const fail = value => {
      const [code, ...message] = String(value).split(':');
      publish([{ type: 'delegation_error', code, message: message.join(':').trim() || code }]);
      complete();
    };
    void execute({ envelope, publish, complete, fail }).catch(error => {
      fail(`DELEGATION_FAILED: ${String(error)}`);
    });
    res.on('close', () => {
      if (!res.writableEnded) res.destroy();
    });
  });

  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  setOrchestratorUrl(baseUrl);
  t.after(() => new Promise(resolve => {
    setOrchestratorUrl('http://127.0.0.1:1');
    server.closeAllConnections();
    server.close(resolve);
  }));
  return { requests };
}
