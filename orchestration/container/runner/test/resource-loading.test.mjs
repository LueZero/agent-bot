import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

async function runProbe(t, script) {
  const root = await fs.mkdtemp(path.join(fileURLToPath(new URL('..', import.meta.url)), '.sdk-probe-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // No inherited credentials, provider endpoints, Pi settings, sessions or plugin state.
  const osEnv = Object.fromEntries(['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
  // Embedded on Windows, pi-subagents 0.34 otherwise treats the test script in
  // argv[1] as the Pi CLI. With no argv[1] it resolves the actual installed bin.
  const moduleUrl = new URL(`./helpers/${script}.mjs`, import.meta.url).href;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(moduleUrl)})`], {
    cwd: root, timeout: 120000,
    env: { ...osEnv, PROBE_ROOT: root, USERPROFILE: root, HOME: root, TEMP: root, TMP: root, TMPDIR: root,
      FILE_ROOT: path.join(root, 'share'), SESSIONS_DIR: path.join(root, 'sessions'), AGENT_DIR: path.join(root, 'source'),
      PI_CODING_AGENT_DIR: path.join(root, 'source'), PI_SUBAGENT_CHILD_AGENT_DIR: path.join(root, 'child-overlay'),
      PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0',
      ORCHESTRATOR_URL: 'http://127.0.0.1:1', RUNNER_LOGS_DIR: path.join(root, 'logs'), STORAGE_DOMAIN_ID: 'shared-main' },
  }).catch(error => { throw new Error(error.message + '\nPROBE STDOUT:\n' + error.stdout + '\nPROBE STDERR:\n' + error.stderr); });
  return stdout;
}

test('real SDK restricts workspace resources and round-trips a TypeBox tool call and legacy JSONL', async t => {
  assert.match(await runProbe(t, 'resource-loading-probe'), /RESOURCE_LOADING_OK/);
});

test('pi-subagents runs a managed foreground child with the pinned CLI and a loopback model', async t => {
  assert.match(await runProbe(t, 'subagent-child-probe'), /SUBAGENT_CHILD_OK/);
});
