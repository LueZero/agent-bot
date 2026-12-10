import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import { AgentCard, Message } from '@a2a-js/sdk';
import { restHandler, UserBuilder } from '@a2a-js/sdk/server/express';

const app = express();
const card = AgentCard.fromJSON({ name: 'Independent CSV service', version: '1', capabilities: {},
  defaultInputModes: ['text/plain', 'image/png'], defaultOutputModes: ['text/plain', 'text/csv', 'image/png'],
  supportedInterfaces: [{ url: process.env.PEER_ORIGIN + '/protocol', protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }] });
const contexts = new Map();
async function download(file) {
  assert.equal(file.content.$case, 'url');
  const url = new URL(file.content.value);
  assert.equal(url.origin, process.env.DOWNLOAD_ORIGIN);
  assert.equal(url.pathname, '/api/attachment-download');
  const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type')?.split(';', 1)[0], file.mediaType);
  return Buffer.from(await response.arrayBuffer());
}
app.use(express.json());
app.post('/verify-attachment', async (req, res, next) => {
  try {
    assert.equal(req.get('authorization'), undefined);
    assert.equal(req.get('x-a2a-secret'), undefined);
    const png = await download({ content: { $case: 'url', value: req.body.url }, mediaType: 'image/png' });
    const hash = createHash('sha256').update(png).digest('hex');
    console.log(JSON.stringify({ attachmentReceived: true, sha256: hash }));
    res.json({ reply: 'PNG SHA256 ' + hash });
  } catch (error) { next(error); }
});
app.use((req, _res, next) => {
  for (const header of ['authorization', 'cookie', 'x-a2a-secret', 'x-forwarded-user', 'x-agent-bot-grant', 'x-delegation-capability'])
    assert.equal(req.get(header), undefined);
  next();
});
app.get('/card', (_req, res) => res.json(AgentCard.toJSON(card)));
app.use('/protocol', restHandler({ userBuilder: UserBuilder.noAuthentication, requestHandler: {
  getAgentCard: async () => card,
  async sendMessage({ message }) {
    assert.deepEqual(message.metadata, {});
    assert.deepEqual(message.extensions, []);
    console.log(JSON.stringify({ received: message.messageId, continued: Boolean(message.contextId) }));
    const tagged = /^\[AUDIT_SPEC:([A-Za-z0-9_-]+)\]$/.exec(message.parts[0]?.content.value);
    if (tagged) {
      const spec = JSON.parse(Buffer.from(tagged[1], 'base64url').toString());
      if (spec.kind === 'soak') {
        assert.equal(Boolean(message.contextId), Boolean(spec.peerPrevious));
        const contextId = message.contextId || randomUUID();
        assert.equal(contexts.get(contextId), spec.peerPrevious, 'Unexpected peer Session context');
        assert.equal(message.parts.length, spec.input ? 2 : 1, 'Stale or missing file Parts');
        const parts = [{ text: `Peer turn ${spec.case} previous ${contexts.get(contextId) ?? 'none'}` }];
        if (spec.input) {
          const file = message.parts[1];
          assert.equal(file.filename, spec.input);
          assert.equal(file.mediaType, 'image/png');
          const image = await download(file);
          parts.push({ filename: 'returned.png', mediaType: 'image/png', raw: image.toString('base64') });
        }
        contexts.set(contextId, spec.case);
        return Message.fromJSON({ role: 'ROLE_AGENT', messageId: randomUUID(), contextId, parts });
      }
    }
    if (message.contextId) {
      assert.ok(contexts.has(message.contextId), 'Unknown continuation context');
      if (message.parts.length === 1) return Message.fromJSON({ role: 'ROLE_AGENT', messageId: randomUUID(), contextId: message.contextId,
        parts: [{ text: 'Previous input: ' + contexts.get(message.contextId) }] });
    }
    assert.equal(message.parts.length, 2);
    const file = message.parts[1];
    assert.equal(file.filename, 'input.txt');
    assert.equal(file.mediaType, 'text/plain');
    const input = await download(file);
    const contextId = message.contextId || randomUUID();
    contexts.set(contextId, input.toString());
    const csv = Buffer.from(`source,bytes\n${input},${input.length}\n`);
    return Message.fromJSON({ role: 'ROLE_AGENT', messageId: randomUUID(), contextId,
      parts: [{ text: 'CSV ready' }, { filename: 'result.csv', mediaType: 'text/csv', raw: csv.toString('base64') }] });
  },
} }));
app.listen(8080);
