import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { after } from 'node:test';
import { policyRevision } from '../../dist/utils/execution-policy.js';

// Runner tests share one process (--experimental-test-isolation=none) and config.js
// reads env once, so every test file imports this first to make values order-independent.
export const TEST_A2A_SECRET = 'runner-test-shared-secret';

const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-tests-'));
after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }));
process.env.A2A_SHARED_SECRET = TEST_A2A_SECRET;
process.env.AGENT_ID = 'runner-test-agent';
process.env.SESSIONS_DIR = path.join(runtimeRoot, 'sessions');
process.env.RUNNER_LOGS_DIR = path.join(runtimeRoot, 'logs');
process.env.WORKSPACE_DIR = path.join(runtimeRoot, 'workspace');
process.env.FILE_ROOT = process.env.WORKSPACE_DIR;
process.env.STORAGE_DOMAIN_ID = 'shared-main';
fs.mkdirSync(process.env.FILE_ROOT, { recursive: true });
fs.writeFileSync(path.join(process.env.FILE_ROOT, '.agent-storage.json'), JSON.stringify({ storageDomainId: process.env.STORAGE_DOMAIN_ID, version: 1 }));
process.env.AGENT_DIR = path.join(runtimeRoot, 'agent-config');
process.env.PI_CODING_AGENT_DIR = path.join(runtimeRoot, 'pi-config');
process.env.ORCHESTRATOR_URL = 'http://127.0.0.1:1';
export const testPolicy = JSON.parse(fs.readFileSync(new URL('../../../../agents/runtime-policy.json', import.meta.url), 'utf8'));
export const policyCacheFile = path.join(process.env.SESSIONS_DIR, 'runtime-policy.json');
export function restorePolicyCache() {
  fs.mkdirSync(process.env.SESSIONS_DIR, { recursive: true });
  fs.writeFileSync(policyCacheFile, JSON.stringify({ policy: testPolicy, revision: policyRevision(testPolicy), verifiedAt: Date.now() }));
}
restorePolicyCache();
