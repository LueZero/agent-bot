// Prepare the simulated second host (Node B): its own agents/ and data/ directories, same source code.
// Node B hosts the remote worker (E2E_REMOTE_WORKER) and registers `main` as a remote A2A agent on Node A,
// so both delegation directions cross hosts over A2A only.
// Node A must register the worker with `a2a.cardUrl` pointing at Node B's Card, for example
// `http://localhost:9001/a2a/agents/<worker>/.well-known/agent-card.json` (no `endpoint`).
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
if (worker.a2a) delete worker.a2a.cardUrl;
worker.endpoint = runnerUrl;
worker.tools = [...new Set([...worker.tools, 'list_agents', 'delegate_agent'])];
writeJson(path.join(B, 'agents', remote, 'agent.json'), worker);

// Node B reaches `main` through the Agent Card that Node A's gateway publishes.
const main = readJson(path.join(A, 'agents/main/agent.json'));
delete main.endpoint;
const nodeA = (process.env.NODE_A_URL ?? 'http://localhost:9000').replace(/\/+$/, '');
main.a2a = { ...main.a2a, cardUrl: `${nodeA}/a2a/agents/main/.well-known/agent-card.json` };
writeJson(path.join(B, 'agents/main/agent.json'), main);
fs.copyFileSync(path.join(A, 'agents/runtime-policy.json'), path.join(B, 'agents/runtime-policy.json'));
for (const d of [`data/sessions/agents/${remote}`, 'logs/agents']) {
  fs.mkdirSync(path.join(B, d), { recursive: true });
}
const sharedRoot = fs.realpathSync(process.env.E2E_SHARED_ROOT ?? path.join(A, 'data/agent-data'));
const marker = readJson(path.join(sharedRoot, '.agent-storage.json'));
fs.writeFileSync(path.join(B, 'shared-storage.env'), 'FILE_ROOT=' + sharedRoot.replaceAll('\\', '/') + '\nCONTAINER_FILE_ROOT=/agent-data\nSTORAGE_DOMAIN_ID=' + marker.storageDomainId + '\n');
console.log(B);
console.log('Start Node B with --env-file=shared-storage.env; its Runner mounts the same share at /agent-data.');
