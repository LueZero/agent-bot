import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareSubagentChildRuntime } from '../dist/model-loader.js';

const piPackage = new URL('../node_modules/@earendil-works/pi-coding-agent/package.json', import.meta.url);
const piCli = fileURLToPath(new URL(JSON.parse(await fs.readFile(piPackage)).bin.pi, piPackage));

test('subagent child pi process resolves the Agent model without writing the Agent source dir', async (t) => {
  const root = await fs.mkdtemp(path.join(fileURLToPath(new URL('..', import.meta.url)), '.child-runtime-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let canLink = true;
  try {
    await fs.writeFile(path.join(root, 'probe'), '');
    await fs.symlink(path.join(root, 'probe'), path.join(root, 'probe-link'));
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    canLink = false;
    t.diagnostic('Host disallows symlinks; testing model overlay without linked Agent resources.');
  }
  const saved = { bin: process.env.PI_SUBAGENT_PI_BINARY, dir: process.env.PI_CODING_AGENT_DIR };
  delete process.env.PI_SUBAGENT_PI_BINARY;
  try {
    const source = path.join(root, 'source');
    const child = path.join(root, 'child');
    await fs.mkdir(source);
    if (canLink) await fs.writeFile(path.join(source, 'AGENTS.md'), 'agent context');
    process.env.PI_CODING_AGENT_DIR = source;
    const config = {
      provider: 'lmstudio', model: 'qwen/qwen3.6-35b-a3b', baseUrl: 'http://lm:1234/v1', apiKey: 'none',
      thinkingLevel: 'medium', contextWindow: 32768, maxTokens: 8192,
    };

    assert.equal(await prepareSubagentChildRuntime(source, config, child), child);
    const wrapper = path.join(child, 'pi-child');
    assert.equal(process.env.PI_SUBAGENT_PI_BINARY, wrapper);
    assert.match(await fs.readFile(wrapper, 'utf8'), /export PI_CODING_AGENT_DIR=.*\nexec pi "\$@"/);
    if (canLink) assert.equal(await fs.readFile(path.join(child, 'AGENTS.md'), 'utf8'), 'agent context');
    assert.deepEqual(await fs.readdir(source), canLink ? ['AGENTS.md'] : []);
    const listed = execFileSync(process.execPath, [piCli, '--list-models', 'qwen3.6'], {
      cwd: root, timeout: 60000, encoding: 'utf8',
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, USERPROFILE: root, HOME: root, TMP: root, TEMP: root, TMPDIR: root,
        PI_CODING_AGENT_DIR: child, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0' },
    });
    assert.match(listed, /lmstudio\s+qwen\/qwen3\.6-35b-a3b\s+32\.8K\s+8\.2K\s+yes/);

    // An Agent-owned models.json stays authoritative and children use /agent-config directly.
    await fs.writeFile(path.join(source, 'models.json'), '{"providers":{}}');
    assert.equal(await prepareSubagentChildRuntime(source, config, child), undefined);
    assert.equal(process.env.PI_SUBAGENT_PI_BINARY, undefined);
    await fs.rm(path.join(source, 'models.json'));

    // An operator-provided binary override is never replaced.
    process.env.PI_SUBAGENT_PI_BINARY = '/custom/pi';
    assert.equal(await prepareSubagentChildRuntime(source, config, child), undefined);
    assert.equal(process.env.PI_SUBAGENT_PI_BINARY, '/custom/pi');
  } finally {
    for (const [key, value] of [['PI_SUBAGENT_PI_BINARY', saved.bin], ['PI_CODING_AGENT_DIR', saved.dir]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
