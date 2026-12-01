import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import express from 'express';
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'session-cleanup-audit-'));
process.env.SESSION_ROOT = path.join(root, 'sessions');
process.env.A2A_SHARED_SECRET = 'cleanup-audit-secret';
process.env.AGENT_ID = 'audit-worker';
await fs.mkdir(process.env.SESSION_ROOT, { recursive: true });
const { SessionStore } = await import('../src/session/session-store.ts');
const { workspaceUiStore,workspaceSessionId } = await import('../src/workspace/ui-store.ts');
const { removeSessionTree } = await import('../src/routes/sessions.ts');
const { buildRunnerA2ACardJson } = await import('../container/runner/src/a2a/server.ts');
test.after(() => fs.rm(root, { recursive: true, force: true }));
async function target(t, managed) {
    const app = express();
    app.use(express.json());
    const removed = [];
    app.delete('/sessions/:id', (req, res) => { removed.push(req.params.id); res.json({ ok: true }); });
    app.delete('/a2a/session/v1/contexts/:id', (req, res) => { removed.push(req.params.id); res.json({ status: 'deleted' }); });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    app.get('/.well-known/agent-card.json', (_req, res) => {
        const card = buildRunnerA2ACardJson(base);
        const extensions = card.capabilities.extensions;
        if (managed)
            extensions.find(e => e.uri === 'urn:agent-bot:session:v1').params.delegatedDeletion = true;
        else
            card.capabilities.extensions = extensions.filter(e => e.uri !== 'urn:agent-bot:session:v1');
        res.json(card);
    });
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return { base, removed };
}
async function tree(id, peer) {
    const store = new SessionStore();
    await store.create({ sessionId: id, userId: 'audit-alice', agentId: 'main', agentEndpoint: peer.base, mode: 'direct' });
    await store.create({ sessionId: id + '-child', userId: 'audit-alice', agentId: 'remote-alias', a2aCardUrl: peer.base + '/.well-known/agent-card.json', mode: 'delegated', parentSessionId: id, parentAgentId: 'main' });
    return store;
}
test('parent deletion follows a remote managed delegated child instead of dropping only its local index', async (t) => {
    const peer = await target(t, true);
    const store = await tree('managed-delete-audit', peer);
    const parent=workspaceSessionId('main','managed-delete-audit'),child=workspaceSessionId('remote-alias','managed-delete-audit-child');
    await workspaceUiStore.change('audit-alice','main',value=>{value.names[parent]='parent';value.previews={[parent]:'parent preview',[child]:'child preview'};value.state.readAt={[parent]:1}});
    await workspaceUiStore.change('audit-alice','retired-agent',value=>{value.previews={[child]:'child in a different scope'}});
    const failures = await removeSessionTree(store, undefined, 'managed-delete-audit', 'audit-alice');
    assert.equal((await workspaceUiStore.read('audit-alice','main')).previews,undefined);
    assert.equal((await workspaceUiStore.read('audit-alice','retired-agent')).previews,undefined);
    assert.deepEqual(failures, []);
    assert.ok(peer.removed.includes('managed-delete-audit-child'), 'remote child deletion was never requested');
    assert.equal(store.get('managed-delete-audit'), undefined);
});
test('a remote peer without deletion support stays pending rather than reporting complete deletion', async (t) => {
    const peer = await target(t, false);
    const store = await tree('unmanaged-delete-audit', peer);
    const parent=workspaceSessionId('main','unmanaged-delete-audit');
    await workspaceUiStore.change('audit-alice','main',value=>{value.previews={[parent]:'pending removal'}});
    const failures = await removeSessionTree(store, undefined, 'unmanaged-delete-audit', 'audit-alice');
    assert.equal((await workspaceUiStore.read('audit-alice','main')).previews,undefined);
    assert.ok(failures.length > 0, 'unconfirmed remote data was silently declared deleted');
    assert.equal(store.get('unmanaged-delete-audit').status, 'deleting');
});
test('a late delegated Run cannot recreate files after the conversation was deleted', async () => {
    const store = new SessionStore();
    const id = 'late-delegated-run-audit';
    await store.create({ sessionId: id, userId: 'audit-alice', agentId: 'worker', mode: 'delegated', parentSessionId: 'parent-audit' });
    await store.markDeleted(id);
    await store.delete(id);
    await assert.rejects(store.recordRun(id, 'late-run', { fromAgentId: 'main', toAgentId: 'worker', status: 'done' }), /closed|deleted/i);
    await assert.rejects(fs.stat(path.join(process.env.SESSION_ROOT, 'runs', id)), { code: 'ENOENT' });
});
test('conversation trees never absorb another owner or a different parent agent branch', async () => {
    const store = new SessionStore();
    const id = 'tree-identity-audit';
    await store.create({ sessionId: id, userId: 'alice', agentId: 'remote-alias', mode: 'direct' });
    await store.create({ sessionId: id + '-own', userId: 'alice', agentId: 'own-worker', mode: 'delegated', parentSessionId: id, parentAgentId: 'remote-alias' });
    await store.create({ sessionId: id + '-foreign', userId: 'managed-alice-on-other-node', agentId: 'return-worker', mode: 'delegated', parentSessionId: id, parentAgentId: 'remote-worker' });
    await store.create({ sessionId: id + '-other-agent', userId: 'alice', agentId: 'other-worker', mode: 'delegated', parentSessionId: id, parentAgentId: 'different-agent' });
    assert.deepEqual(new Set(store.getTree(id, 'alice').map(r => r.sessionId)), new Set([id, id + '-own']));
    assert.deepEqual(store.getTree(id, 'bob'), []);
    await store.markDeleting(id, 'alice');
    assert.equal(store.get(id + '-foreign').status, 'active');
    assert.equal(store.get(id + '-other-agent').status, 'active');
    await store.delete(id, 'alice');
    assert.ok(store.get(id + '-foreign'));
    assert.ok(store.get(id + '-other-agent'));
});
