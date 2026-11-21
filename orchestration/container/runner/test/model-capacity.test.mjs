import assert from 'node:assert/strict';
import test from 'node:test';
import { createAssistantMessageEventStream, isContextOverflow } from '@earendil-works/pi-ai';
import {
  CAPACITY_RETRY_PREFIX,
  clearModelCapacityCache,
  effectiveModelLimits,
  readServerContextLength,
  withSharedContextBackoff,
} from '../dist/model-capacity.js';

const local = { provider: 'lmstudio', model: 'qwen/qwen3.6-35b-a3b', baseUrl: 'http://lm:1234/v1', contextWindow: 131072, maxTokens: 18192 };

test('local limits follow the context the server actually loaded and keep the compaction reserve inside it', () => {
  assert.deepEqual(effectiveModelLimits(local, 32768), { contextWindow: 32768, maxTokens: 8192, serverContextLength: 32768 });
  assert.deepEqual(effectiveModelLimits(local, 262144), { contextWindow: 131072, maxTokens: 18192, serverContextLength: 262144 });
  assert.deepEqual(effectiveModelLimits(local), { contextWindow: 131072, maxTokens: 18192 });
  const cloud = { provider: 'anthropic', model: 'x', contextWindow: undefined, maxTokens: undefined };
  assert.deepEqual(effectiveModelLimits(cloud, 1000), { contextWindow: undefined, maxTokens: undefined });
});

test('LM Studio context probe only trusts a loaded model and caches briefly', async () => {
  clearModelCapacityCache();
  const urls = [];
  let body = { state: 'not-loaded', max_context_length: 262144 };
  const fetchImpl = async url => { urls.push(url); return new Response(JSON.stringify(body)); };
  assert.equal(await readServerContextLength(local, fetchImpl, 0), undefined);
  assert.deepEqual(urls, ['http://lm:1234/api/v0/models/qwen/qwen3.6-35b-a3b']);
  body = { state: 'loaded', loaded_context_length: 32768 };
  assert.equal(await readServerContextLength(local, fetchImpl, 1000), undefined, 'cached within window');
  assert.equal(await readServerContextLength(local, fetchImpl, 31_000), 32768);
  assert.equal(await readServerContextLength({ ...local, provider: 'vllm' }, fetchImpl, 0), undefined);
  clearModelCapacityCache();
  assert.equal(await readServerContextLength(local, async () => { throw new Error('down'); }, 0), undefined);
  clearModelCapacityCache();
});

function failingStream(errorMessage) {
  const stream = createAssistantMessageEventStream();
  const message = { role: 'assistant', content: [], stopReason: 'error', errorMessage, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, timestamp: 1 };
  queueMicrotask(() => { stream.push({ type: 'start', partial: message }); stream.push({ type: 'error', reason: 'error', error: message }); });
  return stream;
}

// Mirrors AgentSession._isRetryableError for the parts relevant here.
const piRetryable = message => !isContextOverflow(message, 32768) && /overloaded/i.test(message.errorMessage);

test('shared KV exhaustion becomes a delayed retryable overload; real overflow stays an overflow', async () => {
  const wrapped = withSharedContextBackoff(async (_m, _c, o) => failingStream(o.text), { minDelayMs: 30, maxDelayMs: 31 });
  const started = Date.now();
  const contention = await wrapped({}, {}, { text: 'Context size has been exceeded.' });
  const events = [];
  for await (const event of contention) events.push(event.type);
  const message = await contention.result();
  assert.deepEqual(events, ['start', 'error']);
  assert.ok(Date.now() - started >= 25, 'retry is spread out instead of firing immediately');
  assert.ok(message.errorMessage.startsWith(CAPACITY_RETRY_PREFIX));
  assert.equal(piRetryable(message), true);

  const overflow = await (await wrapped({}, {}, { text: 'tokens to keep from the initial prompt is greater than the context length' })).result();
  assert.equal(isContextOverflow(overflow, 32768), true, 'single-request overflow is still left to pi compaction');
});

test('abort cancels the capacity backoff wait', async () => {
  const wrapped = withSharedContextBackoff(async (_m, _c, o) => failingStream('Context size has been exceeded.'), { minDelayMs: 60_000, maxDelayMs: 60_001 });
  const controller = new AbortController();
  const started = Date.now();
  const stream = await wrapped({}, {}, { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await stream.result();
  assert.ok(Date.now() - started < 5_000);
});
