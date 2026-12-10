import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

async function writeConfig(t, config) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-agent-config-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'agent.json'), JSON.stringify(config), 'utf8');
  return directory;
}

test('Agent config accepts Card metadata and rejects duplicate or malformed public skills', async t => {
  const { loadAgentConfig } = await import('../dist/agent-config.js');
  const valid = await writeConfig(t, {
    provider: 'test-provider',
    model: 'test-model',
    a2a: {
      version: '1.2.3',
      provider: { organization: 'Example Agent Team', url: 'https://agents.example' },
      skills: [{
        id: 'analysis',
        name: 'Analysis',
        description: 'Analyze supplied technical information.',
        tags: ['analysis'],
        inputModes: ['text/plain', 'text/csv'],
        outputModes: ['application/pdf'],
      }],
    },
  });
  const config = await loadAgentConfig(valid);
  assert.equal(config.a2a.version, '1.2.3');
  assert.equal(config.a2a.skills[0].id, 'analysis');
  const { buildRunnerA2ACardJson } = await import('../dist/a2a/server.js');
  const card = buildRunnerA2ACardJson('https://runner.example', 'analysis', config);
  assert.deepEqual(card.skills[0].inputModes, ['text/plain', 'text/csv']);
  assert.deepEqual(card.skills[0].outputModes, ['application/pdf']);

  const duplicateIds = await writeConfig(t, {
    provider: 'test-provider',
    model: 'test-model',
    a2a: { skills: [
      { id: 'same', name: 'One', description: 'First skill.' },
      { id: 'same', name: 'Two', description: 'Second skill.' },
    ] },
  });
  await assert.rejects(loadAgentConfig(duplicateIds), /duplicate a2a skill id: same/);

  const malformedModes = await writeConfig(t, {
    provider: 'test-provider',
    model: 'test-model',
    a2a: { skills: [{ id: 'bad', name: 'Bad', description: 'Bad modes.', inputModes: [''] }] },
  });
  await assert.rejects(loadAgentConfig(malformedModes), /inputModes must be an array of non-empty strings/);

  const unsupportedModes = await writeConfig(t, {
    provider: 'test-provider',
    model: 'test-model',
    a2a: { skills: [{ id: 'image', name: 'Image', description: 'Image input.', inputModes: ['image/tiff'] }] },
  });
  await assert.rejects(loadAgentConfig(unsupportedModes), /inputModes must use supported MIME types/);

  const invalidCardUrl = await writeConfig(t, {
    provider: 'test-provider',
    model: 'test-model',
    a2a: { cardUrl: 'file:///etc/passwd' },
  });
  await assert.rejects(loadAgentConfig(invalidCardUrl), /a2a.cardUrl must be an absolute HTTP\(S\) URL/);
});

test('all enabled bundled agents publish skills that accept the Runner attachment formats', async () => {
  const { loadAgentConfig } = await import('../dist/agent-config.js');
  const { buildRunnerA2ACardJson } = await import('../dist/a2a/server.js');
  const { STANDARD_MODES } = await import('../dist/a2a/standard-files.js');
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const agentsDir = path.join(projectRoot, 'agents');
  let published = 0;
  for (const entry of await fs.readdir(agentsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const agentId = entry.name;
    const agentDir = path.join(agentsDir, agentId);
    if (!(await fs.readdir(agentDir)).includes('agent.json')) continue;
    const catalog = JSON.parse(await fs.readFile(path.join(agentDir, 'agent.json'), 'utf8'));
    if (!catalog.endpoint || catalog.a2aEnabled === false) continue;
    const config = await loadAgentConfig(agentDir);
    assert.ok(config.a2a?.skills?.length, `${agentId} must define at least one A2A skill`);
    const card = buildRunnerA2ACardJson('https://runner.example', agentId, config);
    assert.deepEqual(
      card.skills.map(skill => skill.id),
      config.a2a.skills.map(skill => skill.id),
      `${agentId} Card must expose configured skills`,
    );
    for (const skill of card.skills) {
      assert.deepEqual(new Set(skill.inputModes), new Set(STANDARD_MODES), `${agentId}/${skill.id} must accept attachments`);
    }
    published++;
  }
  assert.ok(published > 0, 'expected enabled local agents in the bundled catalog');
});

test('explicit model credential references cannot silently select another credential source', async t => {
  const { resolveApiKey } = await import('../dist/agent-config.js');
  const name = `PI_FIXTURE_KEY_${process.pid}`;
  assert.equal(process.env[name], undefined);
  t.after(() => { delete process.env[name]; });
  assert.throws(() => resolveApiKey(`env:${name}`), new RegExp(name));
  process.env[name] = ' ';
  assert.throws(() => resolveApiKey(`env:${name}`), /not configured/);
  process.env[name] = 'fixture-value';
  assert.equal(resolveApiKey(`env:${name}`), 'fixture-value');
  assert.equal(resolveApiKey(undefined), undefined);
  assert.equal(resolveApiKey('none'), undefined);
});

test('invalid tool grants fail config loading instead of falling back to defaults', async t => {
  const { loadAgentConfig } = await import('../dist/agent-config.js');
  for (const [field, value] of [['tools', null], ['excludeTools', 'bash'], ['noTools', true]]) {
    const dir = await writeConfig(t, { provider: 'fixture', model: 'fixture', [field]: value });
    await assert.rejects(loadAgentConfig(dir), new RegExp(field));
  }
});
