// Shared helpers and configuration for the two-node end-to-end suite (see docs/DEPLOYMENT.md; both nodes use the same FILE_ROOT share).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const envKey = process.env.NODE_A_API_KEY
  ?? fs.readFileSync(path.join(root, '.env'), 'utf8').match(/^API_KEY=(.*)$/m)?.[1]?.trim().replace(/^"|"$/g, '');
export const NODES = {
  A: { base: process.env.NODE_A_URL ?? 'http://localhost:9000', key: envKey },
  B: { base: process.env.NODE_B_URL ?? 'http://localhost:9001', key: process.env.NODE_B_API_KEY ?? 'nodeb-test-key' },
};
export const SECRET = process.env.A2A_SECRET;

/** Working directory of the simulated second host (Node B); must match nodeb-setup.mjs. */
export const NODEB_DIR = process.env.NODEB_DIR ?? path.join(os.tmpdir(), 'pi-e2e-nodeb');
/** Docker container that runs Node B's worker Runner. */
export const NODEB_RUNNER = process.env.NODEB_RUNNER_CONTAINER ?? 'agent-nodeb-worker';
/** Runner ports probed by the authentication case (Node A Runners and Node B's worker). */
export const RUNNER_PORTS = (process.env.E2E_RUNNER_PORTS ?? '8001,10108').split(',').map(Number);

function requiredEnv(name, meaning) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name}: ${meaning}`);
  return value;
}

/**
 * Worker roles used by the cases; the coordinator is always `main` on both nodes. Worker IDs depend on
 * the deployment, so they are read lazily from the environment and only required by cases that use them.
 */
export const AGENTS = {
  get local() { return requiredEnv('E2E_LOCAL_WORKER', 'ID of a worker agent hosted by Node A'); },
  get remote() { return requiredEnv('E2E_REMOTE_WORKER', 'ID of the worker agent hosted by Node B (registered on Node A with a2a.cardUrl)'); },
};

export async function api(node, p, { method = 'GET', body, headers = {}, raw = false, timeout = 60000, auth = true } = {}) {
  const n = NODES[node];
  const res = await fetch(n.base + p, {
    method,
    headers: { ...(auth ? { Authorization: `Bearer ${n.key}` } : {}), ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  if (raw) return res;
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}

export async function createSession(node, agentId) {
  const r = await api(node, '/api/sessions', { method: 'POST', body: { agentId } });
  if (r.status !== 201) throw new Error(`create ${agentId}@${node}: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.sessionId;
}

/** Stream /api/messages/send and collect events. */
export async function send(node, body, { abortAfterMs, timeout = 600000, onEvent } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('client-timeout')), timeout);
  let abortTimer;
  if (abortAfterMs) abortTimer = setTimeout(() => ctrl.abort(new Error('client-disconnect')), abortAfterMs);
  const started = Date.now();
  const out = { events: [], text: '', runId: undefined, terminal: undefined, httpStatus: undefined, clientAborted: false };
  try {
    const res = await fetch(NODES[node].base + '/api/messages/send', {
      method: 'POST', signal: ctrl.signal,
      headers: { Authorization: `Bearer ${NODES[node].key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    out.httpStatus = res.status;
    out.runId = res.headers.get('x-run-id') ?? undefined;
    if (!res.ok || !res.body) { out.terminal = { type: 'http', status: res.status, body: await res.text() }; return out; }
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
        const data = block.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6)).join('\n');
        if (!data) continue;
        let evt; try { evt = JSON.parse(data); } catch { continue; }
        out.events.push(evt);
        onEvent?.(evt, out);
        if (evt.type === 'text_delta' && !evt.delegatedTo && typeof evt.delta === 'string') out.text += evt.delta;
        if (evt.type === 'done' || evt.type === 'error') if (!evt.delegatedTo) out.terminal = evt;
      }
    }
  } catch (e) {
    out.clientAborted = ctrl.signal.aborted;
    out.terminal ??= { type: 'client_error', message: String(e?.message ?? e) };
  } finally {
    clearTimeout(timer); clearTimeout(abortTimer);
    out.elapsedMs = Date.now() - started;
  }
  return out;
}

export function summarize(out) {
  const types = {};
  for (const e of out.events) types[e.type] = (types[e.type] ?? 0) + 1;
  const tools = [...new Set(out.events.filter(e => /tool.*start/.test(e.type)).map(e => `${e.delegatedTo ? e.delegatedTo + ':' : ''}${e.toolName}`))];
  const deleg = out.events.filter(e => String(e.type).startsWith('delegation_'))
    .map(e => ({ type: e.type, to: e.delegatedTo, child: e.childSessionId, code: e.code, msg: e.message?.slice?.(0, 200), artifacts: e.artifacts }));
  // Delegation envelopes are consumed by the caller's delegate tool; its args/result are what the user stream sees.
  const isDelegateTool = e => !e.delegatedTo && /^delegate_(agent|parallel)$/.test(e.toolName ?? '');
  const delegateCalls = out.events.filter(e => e.type === 'tool_start' && isDelegateTool(e))
    .flatMap(e => e.args?.tasks?.map(t => t.toAgentId) ?? [e.args?.toAgentId]);
  const delegateResults = out.events.filter(e => e.type === 'tool_end' && isDelegateTool(e))
    .map(e => ({ isError: e.isError, result: JSON.stringify(e.result ?? e.details ?? '').slice(0, 600) }));
  return {
    http: out.httpStatus, runId: out.runId, elapsedMs: out.elapsedMs,
    terminal: out.terminal && { type: out.terminal.type, code: out.terminal.code, message: out.terminal.message?.slice?.(0, 200), stopConfirmed: out.terminal.stopConfirmed, body: out.terminal.body?.slice?.(0, 200) },
    types, tools, delegations: deleg, delegateCalls, delegateResults, text: out.text.slice(0, 700),
  };
}

export async function upload(node, sessionId, name, content, agentId) {
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'text/plain' }), name);
  const r = await api(node, `/api/sessions/${sessionId}/files${agentId ? `?agentId=${agentId}` : ''}`, { method: 'POST', body: form });
  if (r.status !== 201) throw new Error(`upload: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}

export const log = (label, v) => console.log(`\n### ${label}\n${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}`);
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const tag = p => `${p}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
