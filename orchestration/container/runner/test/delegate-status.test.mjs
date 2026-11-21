import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import './helpers/test-env.mjs';

test('delegate_status artifacts are normalized to workspace-relative existing files', async () => {
  const { resolveArtifactPaths } = await import('../dist/tools/delegate-status.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-ws-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-out-'));
  try {
    fs.mkdirSync(path.join(root, 'output'));
    fs.writeFileSync(path.join(root, 'output', 'report.txt'), 'ok');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'no');

    assert.deepEqual(
      await resolveArtifactPaths(root, [path.join(root, 'output', 'report.txt'), 'output\\report.txt', './output/report.txt']),
      { paths: ['output/report.txt'] },
    );
    assert.match((await resolveArtifactPaths(root, ['missing.txt'])).error, /not an existing file/);
    assert.match((await resolveArtifactPaths(root, ['output'])).error, /not an existing file/);
    assert.match((await resolveArtifactPaths(root, [path.join(outside, 'secret.txt')])).error, /outside the workspace/);
    assert.match((await resolveArtifactPaths(root, ['../x.txt'])).error, /outside the workspace/);

    // A link inside the workspace must not export files from elsewhere.
    try { fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt')); } catch { return; }
    assert.match((await resolveArtifactPaths(root, ['link.txt'])).error, /not an existing file/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('delegate_status rejects tool-call markup leaked into text fields instead of dropping artifacts', async () => {
  const { makeDelegateStatusTool } = await import('../dist/tools/delegate-status.js');
  const tool = makeDelegateStatusTool('user-1');
  const leaked = await tool.execute('call-1', {
    status: 'success',
    summary: '已寫入 reverse-t21.txt。\n</summary>\n<parameter=artifacts>\n["/workspace/u/reverse-t21.txt"]',
  });
  assert.equal(leaked.details.isError, true);
  assert.equal(leaked.terminate, undefined);
  assert.match(leaked.content[0].text, /artifacts/);

  const ok = await tool.execute('call-2', { status: 'success', summary: 'Rendered the <summary> element in report.html.' });
  assert.equal(ok.terminate, true);
  assert.equal(ok.details.delegateStatus.summary, 'Rendered the <summary> element in report.html.');
});
