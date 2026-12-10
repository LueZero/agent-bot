import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import './helpers/test-env.mjs';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import {
  CONTEXT_OVERFLOW_ROLLBACK_LABEL,
  checkPromptCapacity,
  estimateConversationTokens,
  estimateFixedOverhead,
  estimateTextTokens,
  isFinalContextOverflow,
  rollbackFailedTurn,
} from '../dist/context-guard.js';

const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = (text) => ({ role: 'user', content: text, timestamp: Date.now() });
const assistant = (text, extra = {}) => ({
  role: 'assistant', content: [{ type: 'text', text }], api: 'openai-completions', provider: 'lmstudio',
  model: 'm', usage, stopReason: 'stop', timestamp: Date.now(), ...extra,
});

test('CJK text is estimated near one token per character, other text with Pi chars/4', () => {
  assert.equal(estimateTextTokens('中文測試'), 4);
  assert.equal(estimateTextTokens('abcdefgh'), 2);
  assert.equal(estimateTextTokens('ab中文'), 3);
});

test('fixed overhead before the first usage counts tool schemas, not only the system prompt', () => {
  const description = '讀取工作區檔案'.repeat(100);
  const session = {
    systemPrompt: '你是助理',
    agent: { state: { tools: [{ name: 'read', description, parameters: { type: 'object', properties: { path: { type: 'string' } } } }] } },
  };
  const overhead = estimateFixedOverhead(session);
  assert.ok(overhead > estimateTextTokens(description), String(overhead));
  assert.equal(estimateFixedOverhead({ systemPrompt: '你是助理' }), 4);
});

test('a single message must leave room for overhead and one full response', () => {
  const limits = { contextWindow: 32768, maxTokens: 8192, overheadTokens: 6000 };
  assert.equal(checkPromptCapacity('中'.repeat(18576), limits).fits, true);
  const over = checkPromptCapacity('中'.repeat(18577), limits);
  assert.equal(over.fits, false);
  assert.equal(over.limitTokens, 18576);
  // Existing 32,000-character cap still admits typical English text in a 32K context.
  assert.equal(checkPromptCapacity('word '.repeat(6400), limits).fits, true);
  // An inflated overhead estimate cannot reject everything.
  assert.equal(checkPromptCapacity('x'.repeat(4000), { ...limits, overheadTokens: 999999 }).fits, true);
  assert.equal(checkPromptCapacity('x', { contextWindow: 0 }), undefined);
});

test('Pi system and tool updates do not consume the conversation budget twice', () => {
  const system = { role: 'system', content: '', sections: { instructions: 'x'.repeat(1024) }, toolsAdded: [{ name: 'read' }] };
  assert.equal(estimateConversationTokens([system, user('abcd'), { ...system, content: 'changed scope' }]), 1);
});

test('only a final provider overflow error triggers rollback', () => {
  const overflow = { stopReason: 'error', errorMessage: 'tokens to keep from the initial prompt is greater than the context length (n_keep: 38519 >= n_ctx: 32768)' };
  assert.equal(isFinalContextOverflow(overflow, 32768), true);
  assert.equal(isFinalContextOverflow({ stopReason: 'error', errorMessage: 'Model server overloaded' }, 32768), false);
  assert.equal(isFinalContextOverflow({ stopReason: 'aborted', errorMessage: overflow.errorMessage }, 32768), false);
  assert.equal(isFinalContextOverflow(undefined, 32768), false);
});

test('rollback removes the failed turn from model context and survives a reload', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-guard-'));
  try {
    const manager = SessionManager.create(dir, dir);
    manager.appendMessage(user('hello'));
    const leafBefore = manager.appendMessage(assistant('hi'));
    const oversized = manager.appendMessage(user('x'.repeat(1000)));
    manager.appendMessage(assistant('', { stopReason: 'error', errorMessage: 'greater than the context length' }));
    const session = { sessionManager: manager, agent: { state: { messages: [] } } };

    assert.equal(rollbackFailedTurn(session, leafBefore), true);
    assert.deepEqual(session.agent.state.messages.map(m => m.role), ['user', 'assistant']);
    assert.equal(manager.getLabel(oversized), CONTEXT_OVERFLOW_ROLLBACK_LABEL);
    assert.equal(rollbackFailedTurn(session, manager.getLeafId()), false);

    const reopened = SessionManager.open(manager.getSessionFile(), dir);
    assert.deepEqual(reopened.buildSessionContext().messages.map(m => m.content), ['hello', [{ type: 'text', text: 'hi' }]]);
    // The abandoned turn stays in the JSONL for audit and history.
    assert.ok(reopened.getEntries().some(entry => entry.id === oversized));

    const next = reopened.appendMessage(user('short'));
    assert.equal(reopened.getEntry(next).parentId, reopened.getBranch().at(-2).id);
    assert.deepEqual(reopened.buildSessionContext().messages.map(m => m.role), ['user', 'assistant', 'user']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rollback of a failed first turn leaves an empty context', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-guard-'));
  try {
    const manager = SessionManager.create(dir, dir);
    manager.appendMessage(user('x'.repeat(1000)));
    manager.appendMessage(assistant('', { stopReason: 'error', errorMessage: 'greater than the context length' }));
    const session = { sessionManager: manager, agent: { state: { messages: [] } } };
    assert.equal(rollbackFailedTurn(session, null), true);
    assert.deepEqual(session.agent.state.messages, []);
    assert.deepEqual(SessionManager.open(manager.getSessionFile(), dir).buildSessionContext().messages, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const OVERFLOW = 'tokens to keep from the initial prompt is greater than the context length (n_keep: 5000 >= n_ctx: 4000)';

async function runPrompt(sessionId, message, turn) {
  const express = (await import('express')).default;
  const { sessions } = await import('../dist/session-manager.js');
  const { createPromptRouter } = await import('../dist/routes/prompt.routes.js');
  const manager = SessionManager.inMemory();
  manager.appendMessage(user('earlier'));
  manager.appendMessage(assistant('earlier answer'));
  const listeners = new Set();
  const emit = event => listeners.forEach(listener => listener(event));
  let promptCalls = 0;
  const session = {
    messages: [], sessionManager: manager, agent: { state: { messages: [] } },
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    prompt: async (text) => {
      promptCalls++;
      entry.promptRun.response.displayableFinalObserved = true;
      manager.appendMessage(user(text));
      for (const [index, message] of turn.entries()) {
        manager.appendMessage(message);
        emit({ type: 'message_end', message });
        if (message.role === 'assistant' && (message.stopReason === 'error' || index === turn.length - 1)) {
          emit({ type: 'agent_end', messages: [message], willRetry: index < turn.length - 1 });
        }
      }
    },
    abortCompaction: () => {}, abort: async () => {},
  };
  const entry = {
    userId: 'u1', mode: 'direct', createdAt: Date.now(), lastUsedAt: Date.now(),
    agentConfig: { contextWindow: 4000, maxTokens: 1000 }, toolsAndSysOverhead: 500, session,
  };
  sessions.set(sessionId, entry);
  const app = express();
  app.use(express.json());
  app.use(createPromptRouter({ agentConfig: { provider: 'test', model: 'test' } }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/sessions/${sessionId}/prompt/stream`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, runId: `run-${sessionId}`, deadlineAt: Date.now() + 10000 }),
    });
    const events = (await response.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    return { events, terminal: events.at(-1), promptCalls, manager, session };
  } finally {
    sessions.delete(sessionId);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

test('route rejects a message that cannot fit before it reaches pi or the session history', async () => {
  const { terminal, promptCalls, manager } = await runPrompt('ctx-guard-oversized', '中'.repeat(3000), []);
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.code, 'CONTEXT_EXCEEDED');
  assert.equal(promptCalls, 0);
  assert.equal(manager.getEntries().length, 2);
});

test('route rolls back a turn whose final model error is a context overflow', async () => {
  const failed = assistant('', { stopReason: 'error', errorMessage: OVERFLOW });
  const { events, terminal, manager, session } = await runPrompt('ctx-guard-overflow', 'short', [failed]);
  assert.equal(terminal.code, 'CONTEXT_EXCEEDED');
  assert.ok(!events.some(event => event.type === 'agent_error'));
  assert.deepEqual(session.agent.state.messages.map(message => message.role), ['user', 'assistant']);
  assert.equal(manager.getLeafEntry().type, 'label');
});

test('a later successful attempt supersedes an earlier error without losing or double-counting Run usage', async () => {
  const failed = assistant('', { stopReason: 'error', errorMessage: OVERFLOW });
  const tool = { role: 'toolResult', toolCallId: 'child', toolName: 'subagent', content: [{ type: 'text', text: 'report' }],
    usage: { ...usage, cacheRead: 3, totalTokens: 18, cost: { ...usage.cost, total: 0.003 } }, isError: false, timestamp: Date.now() };
  const { events, terminal, manager } = await runPrompt('ctx-guard-recovered', 'short', [failed, tool, assistant('recovered')]);
  assert.equal(terminal.type, 'done');
  assert.deepEqual(terminal.usage, { inputTokens: 30, outputTokens: 15, cacheReadTokens: 3, cacheWriteTokens: 0, totalCostUsd: 0.003 });
  assert.ok(!events.some(event => event.type === 'agent_error'));
  assert.equal(manager.getLeafEntry().type, 'message');
});

test('a failed model call does not queue a hidden finalization turn', async () => {
  const { makeFinalResponseGuardExtension } = await import('../dist/response-policy/final-response-guard-extension.js');
  const run = { response: { finalizationAttempted: false, displayableFinalObserved: false, delegatedRun: false } };
  const handlers = {};
  const sent = [];
  makeFinalResponseGuardExtension('guard-session', () => run)({
    on: (name, handler) => { handlers[name] = handler; },
    sendMessage: message => sent.push(message),
  });
  for (const stopReason of ['error', 'aborted']) {
    handlers.agent_end({ type: 'agent_end', messages: [user('q'), assistant('', { stopReason, errorMessage: 'Model server overloaded' })] });
  }
  assert.equal(sent.length, 0);
  assert.equal(run.response.finalizationAttempted, false);
  // A completed turn without a visible answer still gets its one finalization turn.
  handlers.agent_end({ type: 'agent_end', messages: [user('q'), assistant('')] });
  assert.equal(sent.length, 1);
});
