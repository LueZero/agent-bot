import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('Runner Session tombstones survive router/process recreation', async t => {
  const { SessionTombstones } = await import('../dist/utils/session-tombstones.js');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-session-tombstones-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'deleted-sessions.log');
  const first = new SessionTombstones(file);
  await first.ready;
  await first.add('deleted-session');

  const restarted = new SessionTombstones(file);
  await restarted.ready;
  assert.equal(restarted.has('deleted-session'), true);
});
