/**
 * Upload / artifact file-type policy.
 *
 * The client-declared MIME type is never trusted: the stored (and later served) type comes from the
 * file extension through an allowlist. Unlisted extensions are kept as opaque application/octet-stream
 * downloads, while executables and installers are refused, including ones disguised by another extension.
 */

import path from 'node:path';

const TEXT = 'text/plain';

/** Allowlisted extensions and the only MIME type each is stored and served as. */
const ALLOWED_TYPES: Record<string, string> = {
  txt: TEXT, log: TEXT, md: 'text/markdown', markdown: 'text/markdown',
  csv: 'text/csv', tsv: 'text/tab-separated-values',
  json: 'application/json', jsonl: 'application/x-ndjson', ndjson: 'application/x-ndjson',
  xml: 'application/xml', yaml: 'application/yaml', yml: 'application/yaml',
  html: 'text/html', htm: 'text/html', css: 'text/css',
  // Source and configuration files are analysed as plain text.
  ini: TEXT, toml: TEXT, conf: TEXT, cfg: TEXT, properties: TEXT, sql: TEXT,
  js: TEXT, mjs: TEXT, cjs: TEXT, ts: TEXT, tsx: TEXT, jsx: TEXT, py: TEXT, java: TEXT, kt: TEXT,
  c: TEXT, h: TEXT, cpp: TEXT, hpp: TEXT, cs: TEXT, go: TEXT, rs: TEXT, rb: TEXT, php: TEXT,
  sh: TEXT, bash: TEXT, ps1: TEXT, bat: TEXT, cmd: TEXT, vue: TEXT, svelte: TEXT, dockerfile: TEXT,
  pdf: 'application/pdf', rtf: 'application/rtf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', svg: 'image/svg+xml', ico: 'image/x-icon',
  mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm',
  zip: 'application/zip', tar: 'application/x-tar', gz: 'application/gzip', tgz: 'application/gzip',
  '7z': 'application/x-7z-compressed',
};

/** Native executables and installers; never accepted as a conversation file. */
const BLOCKED_EXTENSIONS = new Set([
  'exe', 'dll', 'msi', 'msp', 'com', 'scr', 'pif', 'cpl', 'sys', 'drv', 'ocx',
  'vbs', 'vbe', 'wsf', 'wsh', 'hta', 'lnk', 'reg', 'jar', 'apk', 'app', 'dmg', 'deb', 'rpm',
]);

export class FilePolicyError extends Error {
  readonly code = 'FILE_TYPE_BLOCKED';
}

function isExecutable(buffer: Buffer): boolean {
  if (buffer.length < 4) return false;
  if (buffer[0] === 0x4d && buffer[1] === 0x5a) return true; // MZ: Windows PE
  if (buffer[0] === 0x7f && buffer.toString('latin1', 1, 4) === 'ELF') return true;
  const magic = buffer.readUInt32BE(0);
  return [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(magic); // Mach-O / fat
}

/** Returns the MIME type to store, or throws FilePolicyError when the file must be refused. */
export function resolveUploadType(originalName: string, buffer: Buffer): string {
  const base = path.basename(originalName.replace(/\\/g, '/')).toLowerCase();
  const extension = base.includes('.') ? base.slice(base.lastIndexOf('.') + 1) : base === 'dockerfile' ? base : '';
  if (BLOCKED_EXTENSIONS.has(extension)) {
    throw new FilePolicyError(`File type ".${extension}" is not allowed`);
  }
  if (isExecutable(buffer)) {
    throw new FilePolicyError('Executable files are not allowed');
  }
  return ALLOWED_TYPES[extension] ?? 'application/octet-stream';
}
