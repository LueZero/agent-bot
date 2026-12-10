import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import './helpers/test-env.mjs';

test('custom tool factories read the current run account without caching it at load time', async t => {
  const { loadCustomTools } = await import('../dist/tools/loader.js');
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'custom-tool-account-'));
  t.after(() => fs.rm(agentDir, { recursive: true, force: true }));
  const toolsDir = path.join(agentDir, 'tools');
  await fs.mkdir(toolsDir);
  await fs.writeFile(path.join(toolsDir, 'account.mjs'), `
    export default ({ Type, getUserAccount }) => ({
      name: 'current_account',
      parameters: Type.Object({}),
      execute: async () => ({ details: { account: getUserAccount() } }),
    });
  `);
  await fs.writeFile(path.join(toolsDir, 'existing.mjs'), `
    export default { name: 'existing_tool', execute: async () => ({ details: { ok: true } }) };
  `);
  let account;
  const tools = await loadCustomTools(agentDir, () => account);
  const current = tools.find(tool => tool.name === 'current_account');
  const existing = tools.find(tool => tool.name === 'existing_tool');
  assert.equal((await existing.execute()).details.ok, true);
  account = 'member-account';
  assert.equal((await current.execute()).details.account, 'member-account');
  account = undefined;
  assert.equal((await current.execute()).details.account, undefined);
});

test('custom tool failures are reported in both prompt events and restored history', async () => {
  const { handleEvent } = await import('../dist/controllers/prompt.controller.js');
  const { projectSessionHistory } = await import('../dist/services/session-history.service.js');
  const { emptyRunUsage } = await import('../dist/utils/content.js');
  const result = { content: [{ type: 'text', text: 'File could not be linked' }], details: { isError: true } };
  const events = [];
  handleEvent({ type: 'tool_execution_end', toolCallId: 'file-1', isError: false, result },
    'example', { v: 1 }, new Map([['file-1', 'link_file']]), emptyRunUsage(), {}, event => events.push(event));
  assert.equal(events[0].isError, true);
  const [restored] = projectSessionHistory([{ type: 'message', message: {
    role: 'toolResult', toolCallId: 'file-1', toolName: 'link_file', isError: false, ...result,
  } }], 'example');
  assert.equal(restored.isError, true);});

test('prompt cancellation is run-scoped, persisted, and releases only the completed run', async () => {
  const express = (await import('express')).default;
  const { sessions } = await import('../dist/session-manager.js');
  const { createPromptRouter } = await import('../dist/routes/prompt.routes.js');
  const { createSessionRouter } = await import('../dist/routes/session.routes.js');
  const { promptProcessingLock } = await import('../dist/services/prompt-lock.service.js');
  let release;
  let started;
  let compactionAborts = 0;
  const sessionId = 'lifecycle~d29ya2Vy';
  const ready = new Promise(resolve => { started = resolve; });
  const entry = {
    userId: 'u1', mode: 'delegated', createdAt: Date.now(), lastUsedAt: Date.now(),
    session: {
      messages: [], subscribe: () => () => {},
      prompt: async () => {
        entry.promptRun.response.displayableFinalObserved = true;
        started();
        await new Promise(resolve => { release = resolve; });
      },
      abortCompaction: () => { compactionAborts++; },
      abort: async () => { release(); },
    },
  };
  sessions.set(sessionId, entry);
  const app = express();
  app.use(express.json());
  app.use(createPromptRouter({ agentConfig: { provider: 'test', model: 'test' } }));
  app.use(createSessionRouter());
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/sessions/${sessionId}`;
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const prompt = await post(`${base}/prompt/stream`, { message: 'test', runId: 'run-1', deadlineAt: Date.now() + 5000 });
    const output = prompt.text();
    await ready;
    const wrongRun = await post(`${base}/abort`, { runId: 'old-run' });
    assert.equal((await wrongRun.json()).stopped, true);
    assert.equal(promptProcessingLock.has(sessionId), true);
    assert.equal(compactionAborts, 0);
    const aborted = await post(`${base}/abort`, { runId: 'run-1', reason: 'user_abort' });
    assert.equal((await aborted.json()).stopped, true);
    assert.match(await output, /"code":"CANCELLED"/);
    assert.ok(compactionAborts > 0);
    assert.equal(promptProcessingLock.has(sessionId), false);
    assert.equal((await (await fetch(`${base}/runs/run-1`)).json()).status, 'cancelled');
    const duplicate = await post(`${base}/prompt/stream`, { message: 'do not replay', runId: 'run-1' });
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).code, 'RUN_ALREADY_EXISTS');
    const identity = await post(base.slice(0, base.lastIndexOf('/')), { sessionId, userId: 'u1', mode: 'direct' });
    assert.equal(identity.status, 409);
  } finally {
    sessions.delete(sessionId);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('deletion stays bounded when abort hangs and never clears an unfinished run lock', async () => {
  const express = (await import('express')).default;
  const { sessions } = await import('../dist/session-manager.js');
  const { createPromptRouter } = await import('../dist/routes/prompt.routes.js');
  const { createSessionRouter } = await import('../dist/routes/session.routes.js');
  const { promptProcessingLock } = await import('../dist/services/prompt-lock.service.js');
  const sessionId = 'stubborn-run';
  const { getPromptExecution } = await import('../dist/services/prompt-execution.service.js');
  let release;
  const entry = {
    userId: 'u1', mode: 'delegated', createdAt: Date.now(), lastUsedAt: Date.now(),
    session: {
      messages: [], subscribe: () => () => {},
      prompt: () => new Promise(resolve => { release = resolve; }),
      abortCompaction: () => {}, abort: () => new Promise(() => {}),
    },
  };
  sessions.set(sessionId, entry);
  const app = express();
  app.use(express.json());
  app.use(createPromptRouter({ agentConfig: { provider: 'test', model: 'test' } }));
  app.use(createSessionRouter());
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/sessions/${sessionId}`;
  let body;
  try {
    const response = await fetch(`${base}/prompt/stream`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'task', runId: 'stubborn', deadlineAt: Date.now() + 20000 }),
    });
    body = response.text();
    const deletion = await fetch(base, { method: 'DELETE', signal: AbortSignal.timeout(6000) });
    assert.equal(deletion.status, 409);
    assert.equal((await deletion.json()).code, 'STOP_UNCONFIRMED');
    assert.equal(promptProcessingLock.has(sessionId), true);
    assert.equal(sessions.has(sessionId), true);
    assert.match(await body, /STOP_UNCONFIRMED/);
  } finally {
    const execution = getPromptExecution(sessionId);
    release?.();
    await execution?.done;
    if (body) await body;
    sessions.delete(sessionId);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  assert.equal(promptProcessingLock.has(sessionId), false);
});

test('child workspace remains readable after a runner restart without restoring the agent', async () => {
  const express = (await import('express')).default;
  const { createWorkspaceRouter } = await import('../dist/routes/workspace.routes.js');
  const { SESSIONS_DIR } = await import('../dist/config.js');
  const { userAgentDir } = await import('../dist/workspace-layout.js');
  const id = 'cold-parent~d29ya2Vy';
  const workspace = userAgentDir('cold-user');
  await fs.mkdir(path.join(SESSIONS_DIR, id), { recursive: true });
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(path.join(SESSIONS_DIR, id, `${id}.meta.json`), JSON.stringify({ userId: 'cold-user', mode: 'delegated' }));
  await fs.writeFile(path.join(workspace, 'result.txt'), 'retained result');
  await fs.mkdir(path.join(workspace, '.pi-subagents', 'artifacts'), { recursive: true });
  await fs.writeFile(path.join(workspace, '.pi-subagents', 'artifacts', 'run_input.md'), 'internal');
  const app = express();
  app.use(createWorkspaceRouter());
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = `http://127.0.0.1:${server.address().port}/sessions/${id}/workspace`;
    const listed = await (await fetch(base)).json();
    assert.deepEqual(listed.map(file => file.relativePath), ['result.txt']);
    assert.equal(await (await fetch(`${base}/result.txt`)).text(), 'retained result');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('per-user setup preserves user files and does not mirror Agent source or create platform folders', async () => {
  const { ensureUserAgentDir, userAgentDir } = await import('../dist/workspace-layout.js');
  const { SESSIONS_DIR } = await import('../dist/config.js');
  const source = path.join(path.dirname(SESSIONS_DIR), 'prune-source');
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, 'AGENTS.md'), 'Agent instructions');
  await fs.mkdir(path.join(source, 'skills'), { recursive: true });
  const artifacts = path.join(userAgentDir('prune-user'), '.pi-subagents', 'artifacts');
  await fs.mkdir(path.join(artifacts, 'outputs', 'old-run'), { recursive: true });
  const stale = path.join(artifacts, 'outputs', 'old-run', 'out.md');
  const recent = path.join(artifacts, 'new_input.md');
  await fs.writeFile(stale, 'old');
  await fs.writeFile(recent, 'new');
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await fs.utimes(stale, old, old);
  await ensureUserAgentDir('prune-user', source);
  assert.equal(await fs.readFile(stale, 'utf8'), 'old');
  assert.equal(await fs.readFile(recent, 'utf8'), 'new');
  assert.deepEqual(await fs.readdir(userAgentDir('prune-user')), ['.pi-subagents']);
});

test('delegated local subagents stay foreground and within their owning run budget', async () => {
  const { managedSubagentTool } = await import('../dist/tools/managed-subagent.js');
  const { startPromptExecution } = await import('../dist/services/prompt-execution.service.js');
  const execution = await startPromptExecution('subagent-parent', { runId: 'local-run', deadlineAt: Date.now() + 5000 });
  const calls = [];
  const tool = managedSubagentTool({
    name: 'subagent', label: 'test', description: 'test', parameters: { type: 'object' },
    execute: async (_id, params, signal) => {
      calls.push({ params, signal });
      return { content: [{ type: 'text', text: 'done' }], details: { totalChildUsage: {
        input: params.task === 'invalid' ? Infinity : 2, output: 3, cacheRead: 4, cacheWrite: 5, cost: 0.01, turns: 1,
      } } };
    },
  }, 'subagent-parent', 2);
  try {
    for (const params of [{ async: true }, { action: 'resume' }, { action: 'schedule' }, { chain: [] }, { tasks: [{ count: 3 }] }, { tasks: [{ count: -1 }, { count: 3 }] }, { share: true }, { timeoutMs: -1 }]) {
      assert.equal((await tool.execute('blocked', params)).isError, true);
    }
    const signal = new AbortController().signal;
    const result = await tool.execute('local-child', { agent: 'scout', task: 'read', timeoutMs: 60000 }, signal);
    assert.deepEqual(result.usage, { input: 2, output: 3, cacheRead: 4, cacheWrite: 5, totalTokens: 14,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].params.async, false);
    assert.equal(calls[0].params.artifacts, false);
    assert.equal(calls[0].signal, signal);
    assert.ok(calls[0].params.timeoutMs <= 5000);
    assert.match(calls[0].params.sessionDir, /local-run/);
    assert.equal((await tool.execute('invalid-usage', { agent: 'scout', task: 'invalid' })).usage, undefined);
  } finally {
    await execution.finish();
  }
  assert.equal((await tool.execute('late', { agent: 'scout', task: 'read' })).isError, true);
});

test('installed pi-subagents extension loads through the pinned SDK and accepts the managed wrapper', async () => {
  const { createRequire } = await import('node:module');
  const { DefaultResourceLoader } = await import('@earendil-works/pi-coding-agent');
  const { managedSubagentTool } = await import('../dist/tools/managed-subagent.js');
  const require = createRequire(import.meta.url);
  await fs.mkdir(process.env.PI_CODING_AGENT_DIR, { recursive: true });
  const loader = new DefaultResourceLoader({
    cwd: process.env.PI_CODING_AGENT_DIR,
    agentDir: process.env.PI_CODING_AGENT_DIR,
    additionalExtensionPaths: [path.dirname(require.resolve('pi-subagents/package.json'))],
  });
  await loader.reload();
  const extensions = loader.getExtensions();
  assert.deepEqual(extensions.errors, []);
  const registered = extensions.extensions.flatMap(extension => [...extension.tools.values()])
    .find(tool => tool.definition.name === 'subagent');
  assert.ok(registered, 'actual package must register the expected SDK tool');
  registered.definition = managedSubagentTool(registered.definition, 'plugin-test', 2);
  assert.equal((await registered.definition.execute('blocked-background', { async: true, agent: 'scout' })).isError, true);
});

test('unfinalized persisted runs are interrupted after restart and invalid IDs cannot address disk paths', async () => {
  const { SESSIONS_DIR } = await import('../dist/config.js');
  const { readPromptExecution } = await import('../dist/services/prompt-execution.service.js');
  const directory = path.join(SESSIONS_DIR, 'restart-test', 'runs');
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, 'old-run.json'), JSON.stringify({ status: 'running', runId: 'old-run', sessionId: 'restart-test' }));
  assert.equal((await readPromptExecution('restart-test', 'old-run')).status, 'interrupted');
  await assert.rejects(readPromptExecution('restart-test', '../escape'), /Invalid run identity/);
});

test('a create that arrives after its compensating delete cannot recreate the session', async () => {
  const express = (await import('express')).default;
  const { sessions } = await import('../dist/session-manager.js');
  const { createSessionRouter } = await import('../dist/routes/session.routes.js');
  const app = express();
  app.use(express.json());
  app.use(createSessionRouter());
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/sessions`;
  try {
    assert.equal((await fetch(`${base}/late-create`, { method: 'DELETE' })).status, 200);
    const late = await fetch(base, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'late-create', userId: 'u1' }),
    });
    assert.equal(late.status, 409);
    assert.equal((await late.json()).code, 'SESSION_DELETED');
    assert.equal(sessions.has('late-create'), false);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('health reports unavailable storage instead of accepting work it cannot persist', async () => {
  const express = (await import('express')).default;
  const os = await import('node:os');
  const { createSessionRouter } = await import('../dist/routes/session.routes.js');
  const { storageProbe } = await import('../dist/utils/storage-probe.js');
  const app = express();
  app.use(createSessionRouter());
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-runner-health-'));
  try {
    const health = await fetch(`http://127.0.0.1:${server.address().port}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);

    const blocker = path.join(root, 'not-a-directory');
    await fs.writeFile(blocker, 'x');
    const probe = storageProbe([root, path.join(blocker, 'sessions')], 50);
    assert.equal(await probe(), false);
    await fs.rm(blocker);
    assert.equal(await probe(), false, 'the result is cached briefly');
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(await probe(), true, 'recovers once the storage is usable again');
    assert.deepEqual((await fs.readdir(root)).filter(name => name.startsWith('.health-')), []);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});
