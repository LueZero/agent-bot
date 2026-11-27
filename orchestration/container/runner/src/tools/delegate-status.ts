/** Structured completion handoff for delegated agents. */
import fs from 'fs/promises';
import path from 'path';
import { Type } from '@earendil-works/pi-ai';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { userAgentDir } from '../workspace-layout.js';

export type DelegateStatus = 'success' | 'needs_confirmation';

export interface DelegateStatusReport {
  status: DelegateStatus;
  summary: string;
  remaining?: string;
  artifacts?: string[];
}

interface LegacyDelegateStatusReport {
  completion: 'completed' | 'partial' | 'blocked';
  summary: string;
  remaining?: string;
  canProceedNext?: boolean;
}

/**
 * Normalize current and legacy reports at the transport boundary.
 * Legacy support allows rolling upgrades and replaying older sessions, while
 * newly exposed tool schemas only advertise the two current states.
 */
export function normalizeDelegateStatusReport(
  submitted: DelegateStatusReport | LegacyDelegateStatusReport,
): DelegateStatusReport {
  const report = submitted as DelegateStatusReport & Partial<LegacyDelegateStatusReport>;
  const summary = typeof report.summary === 'string' ? report.summary.trim() : '';
  const remaining = typeof report.remaining === 'string' ? report.remaining.trim() : '';

  let status: DelegateStatus;
  if (report.status === 'success' || report.status === 'needs_confirmation') {
    status = report.status;
  } else {
    status = report.completion === 'completed' && report.canProceedNext !== false && !remaining
      ? 'success'
      : 'needs_confirmation';
  }

  return {
    status,
    summary,
    ...(remaining ? { remaining } : {}),
    ...(Array.isArray(report.artifacts) && report.artifacts.length ? { artifacts: report.artifacts } : {}),
  };
}

/**
 * Convert completed file paths to user-relative references the Orchestrator verifies,
 * so the agent can fix a missing or out-of-workspace file before the run terminates.
 */
export async function resolveArtifactPaths(
  workspaceDir: string,
  submitted: string[],
): Promise<{ paths: string[] } | { error: string }> {
  const root = path.resolve(workspaceDir);
  const realRoot = await fs.realpath(root).catch(() => root);
  const paths: string[] = [];
  for (const raw of submitted) {
    const absolute = path.resolve(root, String(raw).trim().replace(/\\/g, '/'));
    const relative = path.relative(root, absolute);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      return { error: `Artifact "${raw}" is outside the workspace ${root}. Save it under the workspace and submit again.` };
    }
    const real = await fs.realpath(absolute).catch(() => null);
    const stat = real ? await fs.stat(real).catch(() => null) : null;
    const realRelative = real ? path.relative(realRoot, real) : '..';
    if (!stat?.isFile() || realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
      return { error: `Artifact "${raw}" is not an existing file in the workspace ${root}. Fix the path and submit again.` };
    }
    paths.push(relative.split(path.sep).join('/'));
  }
  return { paths: [...new Set(paths)] };
}

/** Leaked tool-call syntax inside a text argument, e.g. "</summary>\n<parameter=artifacts>". */
export const TOOL_MARKUP = /<parameter=|<\/parameter>|<\/(?:summary|remaining|artifacts)>|<\/?tool_call>/i;

export function makeDelegateStatusTool(userId: string): ToolDefinition {
  return {
    name: 'delegate_status',
    label: 'Report delegation status',
    description:
      'Call exactly once when delegated work ends. Report success when complete, or needs_confirmation when the main agent or user must decide how to proceed. ' +
      'A valid report terminates the delegated run immediately. needs_confirmation requires remaining.',
    parameters: Type.Object({
      status: Type.Union([
        Type.Literal('success'),
        Type.Literal('needs_confirmation'),
      ], { description: 'success means complete; needs_confirmation means a decision is required before continuing.' }),
      summary: Type.String({ description: 'Brief summary of completed work or the current state.' }),
      remaining: Type.Optional(Type.String({ description: 'Decision required, blocker, or work that remains.' })),
      artifacts: Type.Optional(Type.Array(Type.String(), {
        maxItems: 8,
        description: 'Completed files to deliver back to the caller, as paths relative to the current working directory (absolute paths inside it are accepted). Other completed files remain visible in the user file list; this list records the current handoff. Do not include directories or files that are still being written.',
      })),
    }),
    async execute(_toolCallId, params) {
      const report = normalizeDelegateStatusReport(params as DelegateStatusReport);
      if (!report.summary) {
        return {
          content: [{ type: 'text' as const, text: 'summary must not be empty. Add a summary and submit the report again.' }],
          details: { isError: true },
        };
      }
      if (report.status === 'needs_confirmation' && !report.remaining) {
        return {
          content: [{ type: 'text' as const, text: 'needs_confirmation requires remaining. Describe what must be decided or completed and submit again.' }],
          details: { isError: true },
        };
      }
      // Some models leak the next argument into the text field (e.g. "</summary><parameter=artifacts>[...]"),
      // which silently drops the artifacts; reject so the model resubmits with proper fields.
      if (TOOL_MARKUP.test(report.summary) || TOOL_MARKUP.test(report.remaining ?? '')) {
        return {
          content: [{ type: 'text' as const, text: 'summary/remaining contain tool-call markup such as <parameter=...>. Put each value in its own field (files go in artifacts as a JSON array) and submit again.' }],
          details: { isError: true },
        };
      }
      if (report.artifacts) {
        const resolved = await resolveArtifactPaths(userAgentDir(userId), report.artifacts);
        if ('error' in resolved) {
          return { content: [{ type: 'text' as const, text: resolved.error }], details: { isError: true } };
        }
        report.artifacts = resolved.paths;
      }
      return {
        content: [{
          type: 'text' as const,
          text: report.status === 'success'
            ? 'Delegated work completed successfully.'
            : 'Delegated work requires confirmation and has been handed back to the main agent.',
        }],
        details: { delegateStatus: report },
        terminate: true,
      };
    },
  };
}
