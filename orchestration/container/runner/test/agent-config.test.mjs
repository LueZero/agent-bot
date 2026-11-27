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
        inputModes: ['text/plain'],
        outputModes: ['text/plain'],
      }],
    },
  });
  const config = await loadAgentConfig(valid);
  assert.equal(config.a2a.version, '1.2.3');
  assert.equal(config.a2a.skills[0].id, 'analysis');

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
    a2a: { skills: [{ id: 'image', name: 'Image', description: 'Image input.', inputModes: ['image/png'] }] },
  });
  await assert.rejects(loadAgentConfig(unsupportedModes), /inputModes currently supports text\/plain only/);

  const invalidCardUrl = await writeConfig(t, {
    provider: 'test-provider',
    model: 'test-model',
    a2a: { cardUrl: 'file:///etc/passwd' },
  });
  await assert.rejects(loadAgentConfig(invalidCardUrl), /a2a.cardUrl must be an absolute HTTP\(S\) URL/);
});

test('built-in Agents publish valid Card skills', async () => {
  const { loadAgentConfig } = await import('../dist/agent-config.js');
  const { buildRunnerA2ACardJson } = await import('../dist/a2a/server.js');
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  for (const agentId of ['main']) {
    const config = await loadAgentConfig(path.join(projectRoot, 'agents', agentId));
    assert.ok(config.a2a?.skills?.length, `${agentId} must define at least one A2A skill`);
    const card = buildRunnerA2ACardJson('https://runner.example', agentId, config);
    assert.deepEqual(
      card.skills.map(skill => skill.id),
      config.a2a.skills.map(skill => skill.id),
      `${agentId} Card must expose configured skills`,
    );
  }
});
