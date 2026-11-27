/** Explicit, non-destructive legacy import. Dry run unless --apply; originals are never removed. */
import 'dotenv/config';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { FILE_ROOT, STORAGE_DOMAIN_ID } from '../dist/config.js';
import { assertStorageRoot, relativeFilePath, resolveStoragePath, safeUserId } from '../dist/files/shared-storage.js';
const option = name => {
  const i = process.argv.indexOf(name); if (i < 0) return undefined;
  const value = process.argv[i + 1]; if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
};
const target = path.resolve(option('--root') ?? FILE_ROOT), domain = option('--domain') ?? STORAGE_DOMAIN_ID;
const uploads = option('--uploads-root'), workspace = option('--workspace-root'), userId = option('--user-id');
const prefix = option('--prefix'), apply = process.argv.includes('--apply');
if (!uploads && !workspace) throw new Error('Provide --uploads-root <old uploads directory>, or --workspace-root <selected output directory> --user-id <verified user>');
if (workspace && !userId) throw new Error('--workspace-root requires an explicit --user-id; legacy sanitized names cannot identify the original user');
if (prefix) relativeFilePath(prefix);
await assertStorageRoot(target, domain);
const jobs = [], skipped = [], conflicts = [], imported = [];
async function sourceFile(root, relative) {
  const base = await fs.realpath(root); let current = base;
  for (const part of relativeFilePath(relative).split('/')) {
    current = path.join(current, part);
    if ((await fs.lstat(current)).isSymbolicLink()) throw new Error('Symbolic link source is not imported');
  }
  if (!(await fs.stat(current)).isFile()) throw new Error('Source is not an ordinary file');
  return current;
}
if (uploads) {
  const records = JSON.parse(await fs.readFile(path.join(uploads, 'files.json'), 'utf8'));
  if (!Array.isArray(records)) throw new Error('Legacy files.json must contain an array');
  for (const record of records) {
    try {
      safeUserId(record.uploadedBy);
      const relative = relativeFilePath(record.source?.path ?? record.originalName);
      jobs.push({ source: await sourceFile(uploads, record.storagePath), userId: record.uploadedBy,
        relativePath: prefix ? `${prefix}/${relative}` : relative, legacyFileId: record.fileId });
    } catch (error) { skipped.push({ legacyFileId: record.fileId, reason: error.message }); }
  }
}
if (workspace) {
  const base = await fs.realpath(workspace);
  const ignored = new Set(['AGENTS.md', 'agent.json', 'auth.json', 'models.json', 'settings.json', 'skills', 'tools', 'extensions', 'prompts', '.env']);
  async function visit(directory, relative = '') {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || entry.name.startsWith('.pi') || entry.name.startsWith('.upload-') || ignored.has(entry.name)) continue;
      const next = relative + entry.name, absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(absolute, next + '/');
      else if (entry.isFile()) jobs.push({ source: absolute, userId, relativePath: prefix ? `${prefix}/${next}` : next });
    }
  }
  await visit(base);
}
const hash = async file => createHash('sha256').update(await fs.readFile(file)).digest('hex');
const destinations = new Set();
for (const job of jobs) {
  try {
    const relative = relativeFilePath(job.relativePath);
    const key = `${safeUserId(job.userId)}/${relative}`;
    if (destinations.has(key)) { conflicts.push({ ...job, reason: 'Multiple sources use the same destination; choose an explicit --prefix' }); continue; }
    destinations.add(key);
    // Dry run does not create user directories or parent paths.
    let destination;
    if (apply) destination = await resolveStoragePath(target, domain, job.userId, relative, true);
    else {
      destination = path.join(target, safeUserId(job.userId), ...relative.split('/'));
      let current = target;
      for (const part of [safeUserId(job.userId), ...relative.split('/')]) {
        current = path.join(current, part);
        const stat = await fs.lstat(current).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
        if (stat?.isSymbolicLink()) throw new Error('Destination crosses a link');
      }
    }
    const existing = await fs.lstat(destination).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
    if (existing) {
      if (!existing.isFile() || await hash(job.source) !== await hash(destination)) { conflicts.push({ ...job, reason: 'Destination already contains different data' }); continue; }
      skipped.push({ ...job, reason: 'Identical file already exists' }); continue;
    }
    if (apply) {
      await fs.copyFile(job.source, destination, constants.COPYFILE_EXCL);
      await fs.chmod(destination, 0o666);
      if (await hash(job.source) !== await hash(destination)) throw new Error('Post-copy checksum mismatch');
    }
    imported.push({ ...job, fileRef: { storageDomainId: domain, relativePath: relative }, action: apply ? 'copied' : 'would-copy' });
  } catch (error) { conflicts.push({ ...job, reason: error.message }); }
}
const report = { mode: apply ? 'apply' : 'dry-run', target, imported, skipped, conflicts };
const reportPath = option('--report');
if (reportPath) await fs.writeFile(path.resolve(reportPath), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(report, null, 2));
if (conflicts.length) process.exitCode = 2;
