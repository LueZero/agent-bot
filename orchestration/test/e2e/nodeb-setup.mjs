// Prepare the simulated second host (Node B): its own agents/ and data/ directories, same source code.
// Node B hosts the remote worker (E2E_REMOTE_WORKER) and routes `main` back to Node A, so both
// delegation directions and every file transfer must cross the Orchestrator HTTP APIs.
// Usage: node test/e2e/nodeb-setup.mjs   → prints the Node B directory
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const remote = process.env.E2E_REMOTE_WORKER?.trim();
if (!remote) throw new Error('Set E2E_REMOTE_WORKER: ID of the worker agent that Node B will host');

const A = fileURLToPath(new URL('../..', import.meta.url));
const B = process.env.NODEB_DIR ?? path.join(os.tmpdir(), 'pi-e2e-nodeb');
const runnerUrl = process.env.NODEB_RUNNER_URL ?? 'http://localhost:10108';
fs.mkdirSync(B, { recursive: true });
for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(A, f), path.join(B, f));
fs.rmSync(path.join(B, 'src'), { recursive: true, force: true });
fs.cpSync(path.join(A, 'src'), path.join(B, 'src'), { recursive: true });
if (!fs.existsSync(path.join(B, 'node_modules'))) {
  // Junction to Node A's dependencies; remove it with `rmdir` (not a recursive delete) during cleanup.
  execSync(`cmd /c mklink /J "${path.join(B, 'node_modules')}" "${path.join(A, 'node_modules')}"`);
}
const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
// Written as UTF-8 without BOM; a BOM makes the Runner fail to parse agent.json.
const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2)); };

// On Node B the worker is local and may start delegations of its own (reverse direction B → A).
const worker = readJson(path.join(A, 'agents', remote, 'agent.json'));
delete worker.remoteOrchestrator; delete worker.remoteAgentId;
worker.endpoint = runnerUrl;
worker.tools = [...new Set([...worker.tools, 'list_agents', 'delegate_agent'])];
writeJson(path.join(B, 'agents', remote, 'agent.json'), worker);

// Node B reaches `main` through Node A's Orchestrator.
const main = readJson(path.join(A, 'agents/main/agent.json'));
delete main.endpoint;
main.remoteOrchestrator = process.env.NODE_A_URL ?? 'http://localhost:9000';
writeJson(path.join(B, 'agents/main/agent.json'), main);
fs.copyFileSync(path.join(A, 'agents/runtime-policy.json'), path.join(B, 'agents/runtime-policy.json'));
for (const d of ['data/workspace/uploads', `data/workspace/agents/${remote}`, `data/sessions/agents/${remote}`, 'logs/agents']) {
  fs.mkdirSync(path.join(B, d), { recursive: true });
}
console.log(B);
