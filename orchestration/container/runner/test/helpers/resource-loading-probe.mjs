import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSession, initSessionManager, deleteSession } from '../../dist/session-manager.js';
import { makeLinkFileTool } from '../../dist/tools/link-file.js';
import { makeDelegateAgentTool, makeDelegateParallelTool } from '../../dist/tools/delegate.js';
import { makeDelegateStatusTool } from '../../dist/tools/delegate-status.js';
import { makeListAgentsTool } from '../../dist/tools/list-agents.js';
import { observeSession } from '../../dist/services/session-observation.service.js';
const root = process.env.PROBE_ROOT, source = path.join(root, 'source');
await fs.mkdir(path.join(source, 'skills', 'source-skill'), { recursive: true });
await fs.writeFile(path.join(source, 'agent.json'), JSON.stringify({ provider: 'openai', model: 'gpt-4o', apiKey: 'none', tools: ['read', 'write', 'link_file'] }));
await fs.writeFile(path.join(source, 'AGENTS.md'), 'TRUSTED_SOURCE_INSTRUCTIONS');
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
console.log('SOURCE_FIXTURE_READY');
initSessionManager({ sourceAgentDir: source, agentConfig: {}, makeToolsForSession: (id, user) => [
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
} finally { entry.session.dispose(); deleteSession('resource-probe'); }

for (const [id, config, mode, expected] of [
  ['explicit-empty', { tools: [] }, 'direct', ['link_file']],
  ['implicit-empty', {}, 'direct', ['link_file']],
  ['coordinator', { tools: ['delegate_status'], delegation: { enabled: true, maxParallel: 2 } }, 'direct', ['delegate_agent', 'delegate_parallel', 'link_file', 'list_agents']],
  ['delegated', { tools: ['read', 'delegate_agent', 'list_agents'], delegation: { enabled: true } }, 'delegated', ['delegate_status', 'link_file', 'read']],
  ['builtin-disabled', { tools: ['grep', 'read', 'link_file'], noTools: 'builtin' }, 'direct', ['link_file']],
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

// pi-subagents owns background watchers even when no model turn is run. This isolated
// probe explicitly exits after assertions/disposal; no task or inference is in flight.
await new Promise(resolve => process.stdout.write('RESOURCE_LOADING_OK\n', resolve));
process.exit(0);
