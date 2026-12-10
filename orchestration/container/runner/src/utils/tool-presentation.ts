export interface ToolPresentation {
  title: string;
  lines: string[];
  link?: { label: string; url: string };
  review?: { fields: { label: string; value: string }[] };
}

export interface FileArtifactCard {
  name: string;
  relativePath: string;
  mimeType: string;
  sizeBytes: number;
  downloadPath: string;
}

export const MAX_TOOL_PRESENTATIONS = 8;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function delegationArtifactCards(value: unknown): FileArtifactCard[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => {
    const file = record(item);
    if (!file || typeof file.fileId !== 'string' || !/^f_[\w-]+$/.test(file.fileId)
      || typeof file.originalName !== 'string' || typeof file.sourcePath !== 'string'
      || typeof file.mimeType !== 'string' || typeof file.sizeBytes !== 'number'
      || !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0) return [];
    return [{ name: file.originalName, relativePath: file.sourcePath, mimeType: file.mimeType,
      sizeBytes: file.sizeBytes, downloadPath: `/api/files/${file.fileId}` }];
  });
}

export function toolFileArtifacts(details: unknown): FileArtifactCard[] {
  return delegationArtifactCards(record(details)?.verifiedDelegationArtifacts);
}

function readReview(value: unknown): ToolPresentation['review'] {
  const fields = record(value)?.fields;
  if (!Array.isArray(fields) || fields.length === 0 || fields.length > 8) return undefined;
  const result = [];
  for (const item of fields) {
    const field = record(item);
    if (!field || typeof field.label !== 'string' || !field.label.trim() || field.label.length > 80
      || typeof field.value !== 'string' || !field.value.trim() || field.value.length > 500) return undefined;
    result.push({ label: field.label, value: field.value });
  }
  return { fields: result };
}

export function readToolPresentations(value: unknown): ToolPresentation[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_TOOL_PRESENTATIONS).flatMap(item => {
    const card = record(item);
    if (!card || typeof card.title !== 'string' || !card.title.trim() || card.title.length > 250
      || !Array.isArray(card.lines) || card.lines.length > 24
      || !card.lines.every((line): line is string => typeof line === 'string' && line.length <= 2000)) return [];
    const link = record(card.link);
    const url = typeof link?.url === 'string' && link.url.length <= 2048 ? URL.parse(link.url) : null;
    const safeLink = url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      && typeof link?.label === 'string' && link.label.trim() && link.label.length <= 100
      ? { label: link.label, url: url.href } : undefined;
    const review = readReview(card.review);
    return [{ title: card.title, lines: card.lines, ...(safeLink ? { link: safeLink } : {}), ...(review ? { review } : {}) }];
  });
}

export function toolResultPresentations(details: unknown, failed: boolean): ToolPresentation[] {
  const fields = record(details);
  const own = failed ? [] : readToolPresentations([fields?.presentation]);
  return [...own, ...readToolPresentations(fields?.presentations)].slice(0, MAX_TOOL_PRESENTATIONS);
}

export function withoutToolPresentations(details: unknown): unknown {
  const fields = record(details);
  if (!fields || (!('presentation' in fields) && !('presentations' in fields) && !('verifiedDelegationArtifacts' in fields))) return details;
  const { presentation, presentations, verifiedDelegationArtifacts, ...rest } = fields;
  return rest;
}
