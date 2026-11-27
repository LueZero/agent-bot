import './helpers/test-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

test('real SDK Session loads Agent source instructions and skills independently of shared user files', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'resource-probe-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('./helpers/resource-loading-probe.mjs', import.meta.url))], {
    timeout: 35000,
    env: { ...process.env, PROBE_ROOT: root, USERPROFILE: root, HOME: root, FILE_ROOT: path.join(root, 'share'), SESSIONS_DIR: path.join(root, 'sessions'),
      PI_CODING_AGENT_DIR: path.join(root, 'pi-config'), RUNNER_LOGS_DIR: path.join(root, 'logs'), STORAGE_DOMAIN_ID: 'shared-main' },
  }).catch(error => { throw new Error(error.message + '\nPROBE STDOUT:\n' + error.stdout + '\nPROBE STDERR:\n' + error.stderr); });
  assert.match(stdout, /RESOURCE_LOADING_OK/);
});
