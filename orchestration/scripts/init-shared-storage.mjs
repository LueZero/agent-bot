import 'dotenv/config';
import path from 'node:path';
import { initializeStorageRoot } from '../dist/files/shared-storage.js';
import { FILE_ROOT, STORAGE_DOMAIN_ID } from '../dist/config.js';

const option = name => {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
};
const root = path.resolve(option('--root') ?? FILE_ROOT);
const domain = option('--domain') ?? STORAGE_DOMAIN_ID;
await initializeStorageRoot(root, domain);
console.log(`Shared storage initialized: ${root} (domain ${domain}). Mount this same directory into every node.`);
