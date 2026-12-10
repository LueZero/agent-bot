import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { beginPromptRun, createSession, getOrRestoreSession, initSessionManager, deleteSession } from '../../dist/session-manager.js';
import { loadSessionHistory } from '../../dist/services/session-history.service.js';
import { makeLinkFileTool } from '../../dist/tools/link-file.js';
import { makeDelegateAgentTool, makeDelegateParallelTool } from '../../dist/tools/delegate.js';
import { makeDelegateStatusTool } from '../../dist/tools/delegate-status.js';
import { makeListAgentsTool } from '../../dist/tools/list-agents.js';
import { observeSession } from '../../dist/services/session-observation.service.js';
const root = process.env.PROBE_ROOT, source = path.join(root, 'source');
await fs.mkdir(path.join(source, 'skills', 'source-skill'), { recursive: true });
await fs.writeFile(path.join(source, 'agent.json'), JSON.stringify({ provider: 'openai', model: 'gpt-4o', apiKey: 'none', tools: ['read', 'write', 'link_file'] }));
await fs.writeFile(path.join(source, 'AGENTS.md'), 'TRUSTED_SOURCE_INSTRUCTIONS');
await fs.writeFile(path.join(source, 'APPEND_SYSTEM.md'), 'TRUSTED_APPEND_GUIDANCE');
await fs.writeFile(path.join(source, 'models.json'), '{"providers":{}}');
await fs.writeFile(path.join(source, 'skills', 'source-skill', 'SKILL.md'), '---\nname: source-skill\ndescription: Source skill\n---\nSource content\n');
await fs.mkdir(process.env.FILE_ROOT, { recursive: true });
await fs.writeFile(path.join(process.env.FILE_ROOT, '.agent-storage.json'), '{"storageDomainId":"shared-main","version":1}');
const userRoot = path.join(process.env.FILE_ROOT, 'test-user');
await fs.mkdir(path.join(userRoot, '.pi', 'skills', 'uploaded-skill'), { recursive: true });
await fs.writeFile(path.join(userRoot, 'AGENTS.md'), 'UNTRUSTED_UPLOADED_INSTRUCTIONS');
await fs.writeFile(path.join(userRoot, '.pi', 'SYSTEM.md'), 'UNTRUSTED_UPLOADED_SYSTEM');
await fs.writeFile(path.join(userRoot, '.pi', 'APPEND_SYSTEM.md'), 'UNTRUSTED_UPLOADED_APPEND');
await fs.writeFile(path.join(userRoot, '.pi', 'skills', 'uploaded-skill', 'SKILL.md'), '---\nname: uploaded-skill\ndescription: Untrusted upload\n---\nUpload\n');
const marker = path.join(root, 'unexpected-mcp-start');
const mcpConfig = JSON.stringify({ mcpServers: { fixture: { command: process.execPath,
  args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'started')`] } } });
await fs.writeFile(path.join(userRoot, '.pi', 'mcp.json'), mcpConfig);
await fs.writeFile(path.join(source, 'mcp.json'), mcpConfig);
console.log('SOURCE_FIXTURE_READY');
initSessionManager({ sourceAgentDir: source, makeToolsForSession: (id, user) => [
  makeLinkFileTool(user), makeDelegateAgentTool(id, () => undefined), makeListAgentsTool(id, () => undefined),
  makeDelegateParallelTool(id, () => undefined, 2), makeDelegateStatusTool(user),
] });
const entry = await createSession('resource-probe', 'transport-owner', { storageBinding: { storageDomainId: 'shared-main', storageUserId: 'test-user' } });
console.log('SESSION_CREATED');
try {
  const loader = entry.session.resourceLoader;
  assert.deepEqual(loader.getAgentsFiles().agentsFiles.map(f => f.content), ['TRUSTED_SOURCE_INSTRUCTIONS']);
  assert.deepEqual(loader.getSkills().skills.map(s => s.name).sort(), ['pi-subagents', 'source-skill']);
  assert.doesNotMatch(entry.session.systemPrompt, /UNTRUSTED_UPLOADED/);
  assert.match(entry.session.systemPrompt, /TRUSTED_SOURCE_INSTRUCTIONS/);
  const append = loader.getAppendSystemPrompt();
  assert.match(append[0], /SYSTEM SECURITY POLICY/);
  assert.ok(append.slice(1).includes('TRUSTED_APPEND_GUIDANCE'));
  assert.ok(entry.session.systemPrompt.includes(JSON.stringify(userRoot)));
  assert.ok(entry.session.systemPrompt.includes(JSON.stringify(source)));
  assert.equal(entry.storageUserId, 'test-user');
  assert.equal(entry.userId, 'transport-owner');
  assert.deepEqual((await fs.readdir(userRoot)).sort(), ['.pi', 'AGENTS.md']);
  const toolNames = entry.session.getAllTools().map(t => t.name);
  assert.ok(toolNames.includes('link_file'));
  assert.ok(!toolNames.includes('read_shared_file'));
  const runtime = observeSession(entry, undefined, false);
  assert.equal(runtime.state, 'idle'); assert.equal(runtime.capabilities.resolved, true);
  assert.deepEqual(runtime.capabilities.tools.map(tool => tool.name).sort(), entry.session.getActiveToolNames().sort());
  assert.equal(runtime.capabilities.tools.find(tool => tool.name === 'link_file').parameters.type, 'object');
  assert.equal(runtime.model.id, entry.session.model.id);
  assert.ok(!loader.getExtensions().extensions.some(extension => extension.path === 'builtin:mcp'));
  assert.ok(!entry.session.getCallableToolNames().some(name => name.startsWith('mcp__')));
  assert.equal(loader.getSystemPromptSource(), undefined);
  assert.deepEqual(loader.getAppendSystemPromptSources(), []);
} finally { entry.session.dispose(); deleteSession('resource-probe'); }

for (const [id, config, mode, expected] of [
  ['explicit-empty', { tools: [] }, 'direct', ['link_file']],
  ['implicit-empty', {}, 'direct', ['link_file']],
  ['coordinator', { tools: ['delegate_status'], delegation: { enabled: true, maxParallel: 2 } }, 'direct', ['delegate_agent', 'delegate_parallel', 'link_file', 'list_agents']],
  ['delegated', { tools: ['read', 'delegate_agent', 'list_agents'], delegation: { enabled: true } }, 'delegated', ['delegate_status', 'link_file', 'read']],
  ['builtin-disabled', { tools: ['grep', 'read', 'powershell', 'link_file'], noTools: 'builtin' }, 'direct', ['link_file']],
  ['all-disabled', { tools: ['read'], noTools: 'all', delegation: { enabled: true } }, 'direct', []],
  ['excluded', { tools: ['read'], excludeTools: ['read', 'link_file'] }, 'direct', []],
]) {
  await fs.writeFile(path.join(source, 'agent.json'), JSON.stringify({ provider: 'openai', model: 'gpt-4o', ...config }));
  const probe = await createSession(id, 'test-user', { mode });
  try {
    assert.deepEqual(probe.session.getActiveToolNames().sort(), expected, id);
    assert.deepEqual(probe.session.getAllTools().map(tool => tool.name).sort(), expected, id);
  } finally { probe.session.dispose(); deleteSession(id); }
}

// Exercise the deployed TypeBox tool factory, model/auth runtime, and JSONL resume.
// The provider transport is wholly in-process; unexpected destinations fail closed.
await fs.mkdir(path.join(source, 'tools'));
await fs.writeFile(path.join(source, 'tools', 'echo-value.mjs'), `
export default ({ Type }) => ({
  name: 'echo_value', label: 'Echo value', description: 'Echo the fixture value',
  parameters: Type.Object({ value: Type.String() }),
  async execute(_id, { value }) {
    return { content: [{ type: 'text', text: value }], details: {} };
  },
});
`);
const config = { provider: 'fixture', model: 'local', baseUrl: 'http://fixture.invalid/v1', apiKey: 'fixture-key', tools: ['echo_value'] };
await fs.writeFile(path.join(source, 'agent.json'), JSON.stringify(config));
const requests = [];
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  assert.equal(request.url, 'http://fixture.invalid/v1/chat/completions');
  assert.equal(request.headers.get('authorization'), 'Bearer fixture-key');
  requests.push(await request.json());
  const callingTool = requests.length === 1;
  const delta = callingTool
    ? { tool_calls: [{ index: 0, id: 'tool-1', type: 'function', function: { name: 'echo_value', arguments: '{"value":"LOCAL_TOOL_RESULT"}' } }] }
    : { content: 'fixture complete' };
  const chunk = { id: 'fixture-response', object: 'chat.completion.chunk', created: 1, model: 'local',
    choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: callingTool ? 'tool_calls' : 'stop' }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
};
const id = 'sdk-roundtrip';
const sessionFile = path.join(process.env.SESSIONS_DIR, id, `${id}.jsonl`);
// Session header and conversation from the pre-upgrade v3 JSONL format.
const timestamp = new Date().toISOString();
await fs.mkdir(path.dirname(sessionFile));
await fs.writeFile(sessionFile, [
  { type: 'session', version: 3, id: 'legacy-fixture', cwd: userRoot, timestamp },
  { type: 'message', id: '1234abcd', parentId: null, timestamp, message: { role: 'user', content: 'legacy turn', timestamp: 1 } },
  { type: 'message', id: 'abcd1234', parentId: '1234abcd', timestamp, message: {
    role: 'assistant', content: [{ type: 'text', text: 'legacy reply' }], api: 'openai-completions', provider: 'fixture', model: 'local',
    usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop', timestamp: 2,
  } },
].map(value => JSON.stringify(value)).join('\n') + '\n');
const roundtrip = await createSession(id, 'test-user');
try {
  const prompt = 'Use the local tool.';
  beginPromptRun(roundtrip, prompt);
  await roundtrip.session.prompt(prompt);
  assert.equal(requests.length, 2);
  assert.equal(roundtrip.promptRun.toolCallCount, 1);
  assert.ok(roundtrip.promptRun.response.displayableFinalObserved);
  assert.ok(requests[0].messages.some(msg => msg.content === 'legacy turn'));
  const schema = requests[0].tools.find(tool => tool.function?.name === 'echo_value').function.parameters;
  assert.equal(schema.type, 'object');
  assert.deepEqual(schema.required, ['value']);
  assert.ok(requests[1].messages.some(msg => msg.role === 'tool' && msg.content === 'LOCAL_TOOL_RESULT'));
} finally { roundtrip.session.dispose(); deleteSession(id); }
const restored = await getOrRestoreSession(id);
try {
  assert.ok(restored);
  assert.equal(restored.session.sessionManager.getSessionFile(), sessionFile);
  assert.equal(restored.session.sessionManager.getCwd(), userRoot);
  const history = await loadSessionHistory(id);
  assert.deepEqual(history.map(msg => msg.role), ['user', 'assistant', 'user', 'assistant', 'toolResult', 'assistant']);
  assert.equal(history.at(-1).content, 'fixture complete');
  assert.deepEqual(restored.session.getActiveToolNames().sort(), ['echo_value', 'link_file']);
} finally { restored?.session.dispose(); deleteSession(id); }
await fs.writeFile(path.join(source, 'agent.json'), JSON.stringify({ ...config, tools: ['delegate_*'] }));
await assert.rejects(createSession('wildcard', 'test-user'), /exact tool names/);
await assert.rejects(fs.access(marker), { code: 'ENOENT' });

// pi-subagents owns background watchers even when no model turn is run. This isolated
// probe explicitly exits after assertions/disposal; no task or inference is in flight.
await new Promise(resolve => process.stdout.write('RESOURCE_LOADING_OK\n', resolve));
process.exit(0);
