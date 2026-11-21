import fs from 'node:fs';
import path from 'node:path';
import type { RequestHandler, Response } from 'express';
import { parsePolicy, policyRevision, restrictPolicy, clientBudgets, ExecutionFailure, type ExecutionPolicy } from '../utils/execution-policy.js';
import { AGENTS_DIR } from '../config.js';
import type { SessionStore } from '../session/session-store.js';

export function readNodePolicy(): ExecutionPolicy {
  const filename = process.env.EXECUTION_POLICY_FILE ?? path.join(AGENTS_DIR, 'runtime-policy.json');
  try {
    return parsePolicy(JSON.parse(fs.readFileSync(filename, 'utf8')));
  } catch (error) {
    throw new ExecutionFailure('POLICY_INVALID', `Unable to load execution policy: ${String(error)}`, 'configuration');
  }
}

export const withExecutionPolicy: RequestHandler = (req, res, next) => {
  try {
    res.locals.executionPolicy = restrictPolicy(readNodePolicy(), req.body?.executionPolicy);
    next();
  } catch (error) {
    console.error('[execution-policy]', error);
    res.status(503).json({ error: String(error), code: 'POLICY_INVALID', phase: 'configuration' });
  }
};

export function requestPolicy(res: Response): ExecutionPolicy {
  return parsePolicy(res.locals.executionPolicy);
}

export async function policyForRun(store: SessionStore, sessionId: string, runId: string): Promise<ExecutionPolicy> {
  try {
    const record = await store.readRun?.(sessionId, runId);
    if (record?.policy) return parsePolicy(record.policy);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return readNodePolicy();
}

export const serveExecutionPolicy: RequestHandler = (_req, res) => {
  try {
    const policy = readNodePolicy();
    res.json({
      policy, revision: policyRevision(policy), source: 'central', verifiedAt: Date.now(),
      client: clientBudgets(policy),
    });
  } catch (error) {
    console.error('[execution-policy]', error);
    res.status(503).json({ error: String(error), code: 'POLICY_INVALID' });
  }
};
