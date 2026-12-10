import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createSession, initSessionManager } from '../../dist/session-manager.js';
import { startPromptExecution } from '../../dist/services/prompt-execution.service.js';
import { policyRevision } from '../../dist/utils/execution-policy.js';

const source = process.env.AGENT_DIR;
await fs.mkdir(path.join(source, 'agents'), { recursive: true });
await fs.mkdir(process.env.FILE_ROOT);
await fs.writeFile(path.join(process.env.FILE_ROOT, '.agent-storage.json'), '{"storageDomainId":"shared-main","version":1}');
const policy = JSON.parse(await fs.readFile(new URL('../../../../agents/runtime-policy.json', import.meta.url)));
globalThis.fetch = async (url) => {
  assert.equal(String(url), `${process.env.ORCHESTRATOR_URL}/a2a/runtime-policy`);
  return Response.json({ policy, revision: policyRevision(policy) });
};

const requests = [];
const server = createServer(async (req, res) => {
  if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
  const body = [];
  for await (const chunk of req) body.push(chunk);
  requests.push(JSON.parse(Buffer.concat(body)));
  const chunk = { id: 'child-test', object: 'chat.completion.chunk', created: 1, model: 'local',
    choices: [{ index: 0, delta: { role: 'assistant', content: 'verified child reply' }, finish_reason: 'stop' }] };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
try {
  await fs.writeFile(path.join(source, 'agent.json'), JSON.stringify({ provider: 'fixture', model: 'local', baseUrl, apiKey: 'none', tools: ['subagent'] }));
  await fs.writeFile(path.join(source, 'models.json'), JSON.stringify({ providers: {
    fixture: { api: 'openai-completions', baseUrl, apiKey: 'local-no-auth', models: [{ id: 'local', contextWindow: 16384, maxTokens: 1024 }] },
  } }));
  await fs.writeFile(path.join(source, 'agents', 'fixture-child.md'), '---\nname: fixture-child\ndescription: Local fixture\nmodel: fixture/local\ntools: read\n---\nReturn a short response.\n');
  if (process.platform !== 'win32') {
    const bin = path.join(process.env.PROBE_ROOT, 'bin');
    await fs.mkdir(bin);
    await fs.copyFile(new URL('../../bin/pi', import.meta.url), path.join(bin, 'pi'));
    await fs.chmod(path.join(bin, 'pi'), 0o755);
    await fs.symlink(fileURLToPath(new URL('../../node_modules', import.meta.url)), path.join(process.env.PROBE_ROOT, 'node_modules'));
    process.env.PATH = bin + path.delimiter + process.env.PATH;
  }
  initSessionManager({ sourceAgentDir: source, makeToolsForSession: () => [] });
  const sessionId = 'plugin-fixture';
  const { session } = await createSession(sessionId, 'test-user', { mode: 'delegated' });
  const execution = await startPromptExecution(sessionId, { runId: 'foreground-child', deadlineAt: Date.now() + 60000 });
  try {
    const tool = session.agent.state.tools.find(tool => tool.name === 'subagent');
    const result = await tool.execute('local-call', { agent: 'fixture-child', task: 'Return the fixture reply.' }, new AbortController().signal);
    assert.match(result.content.map(block => block.text).join(' '), /verified child reply/);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].model, 'local');
  } finally { await execution.finish(); session.dispose(); }
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
await new Promise(resolve => process.stdout.write('SUBAGENT_CHILD_OK\n', resolve));
process.exit(0);
