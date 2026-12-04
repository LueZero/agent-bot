import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadVoiceResources, readVoiceSkillReference, VoiceSkillSession } from '../dist/agent/resources.js';

test('voice skills reject invalid metadata and reference traversal', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'voice-skill-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const skill = path.join(directory, 'skills', 'sample');
  await mkdir(path.join(skill, 'references'), { recursive: true });
  await writeFile(path.join(directory, 'AGENTS.md'), 'Agent');
  await writeFile(path.join(skill, 'SKILL.md'), '---\nname: wrong\ndescription: Test\n---\nInstructions');
  await assert.rejects(loadVoiceResources({ agentDir: directory }), /Invalid skill name/);
  await writeFile(path.join(skill, 'SKILL.md'), '---\nname: sample\ndescription: Test\n---\nInstructions');
  const resources = await loadVoiceResources({ agentDir: directory });
  await assert.rejects(readVoiceSkillReference(resources, 'sample', 'references/../../AGENTS.md'), /reference/);
  await assert.rejects(readVoiceSkillReference(resources, 'sample', 'scripts/action.js'), /reference/);
  await assert.rejects(readVoiceSkillReference(resources, 'missing', 'references/file.md'), /not found/);
});

test('skill activation is per session and resources reload for new sessions', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'voice-skill-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const skill = path.join(directory, 'skills', 'sample');
  await mkdir(path.join(skill, 'references'), { recursive: true });
  await writeFile(path.join(directory, 'AGENTS.md'), 'First');
  await writeFile(path.join(skill, 'SKILL.md'), '---\nname: sample\ndescription: Test\n---\nInstructions');
  await writeFile(path.join(skill, 'references', 'guide.md'), 'Guide');
  const resources = await loadVoiceResources({ agentDir: directory });
  const first = new VoiceSkillSession(resources);
  const second = new VoiceSkillSession(resources);
  await first.execute('load_skill', { name: 'sample' });
  assert.equal((await first.execute('read_skill_reference', { name: 'sample', path: 'references/guide.md' })).content, 'Guide');
  await assert.rejects(second.execute('read_skill_reference', { name: 'sample', path: 'references/guide.md' }), /activated/);
  await writeFile(path.join(directory, 'AGENTS.md'), 'Second');
  assert.equal((await loadVoiceResources({ agentDir: directory })).instructions, 'Second');
});
