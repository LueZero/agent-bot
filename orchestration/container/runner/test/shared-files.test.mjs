import './helpers/test-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { FILE_ROOT, STORAGE_DOMAIN_ID } from '../dist/config.js';
import { storageUserRoot, resolveFileReferences } from '../dist/shared-storage.js';
import { makeLinkFileTool } from '../dist/tools/link-file.js';

test('link_file returns a portable card for a completed user file without copying it', async () => {
  const user = await storageUserRoot(FILE_ROOT, STORAGE_DOMAIN_ID, 'link-user');
  await fs.writeFile(path.join(user, 'report.txt'), 'complete');
  const tool = makeLinkFileTool('link-user');
  const result = await tool.execute('call', { path: 'report.txt' });
  const card = JSON.parse(result.content[0].text.split('\n')[1]);
  assert.deepEqual(card.fileRef, { storageDomainId: STORAGE_DOMAIN_ID, relativePath: 'report.txt' });
  assert.match(card.downloadPath, /^\/api\/files\/f_/);
  assert.equal(card.sizeBytes, 8);
  assert.deepEqual(await fs.readdir(user), ['report.txt']);
  assert.equal((await tool.execute('bad', { path: '../other/report.txt' })).details.isError, true);
  assert.equal((await makeLinkFileTool('another-user').execute('bad', { path: 'report.txt' })).details.isError, true);
  const prefixed = await tool.execute('prefixed', { path: 'link-user/report.txt' });
  assert.equal(prefixed.details.isError, true);
  assert.match(prefixed.content[0].text, /exact relativePath.*without prefixing the user directory/);
  assert.ok(!prefixed.content[0].text.includes(user), 'A missing file must not advertise the absolute storage path');
});

test('remote mapped identity resolves references under the signed storage owner', async () => {
  const user = await storageUserRoot(FILE_ROOT, STORAGE_DOMAIN_ID, 'canonical-user');
  await fs.writeFile(path.join(user, 'data.csv'), 'a,b');
  const ref = { storageDomainId: STORAGE_DOMAIN_ID, relativePath: 'data.csv' };
  const files = await resolveFileReferences(FILE_ROOT, STORAGE_DOMAIN_ID, { storageDomainId: STORAGE_DOMAIN_ID, storageUserId: 'canonical-user' }, [ref]);
  assert.equal(files[0].containerPath, path.join(user, 'data.csv'));
  await assert.rejects(resolveFileReferences(FILE_ROOT, STORAGE_DOMAIN_ID, undefined, [ref]), { code: 'STORAGE_BINDING_REQUIRED' });
  await assert.rejects(resolveFileReferences(FILE_ROOT, STORAGE_DOMAIN_ID, { storageDomainId: STORAGE_DOMAIN_ID, storageUserId: 'hashed-transport-owner' }, [ref]), { code: 'FILE_NOT_FOUND', status: 404 });
});
