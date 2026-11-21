/**
 * Model capacity guards for self-hosted OpenAI-compatible servers.
 *
 * 1. LM Studio may load a model with a smaller context than agent.json declares
 *    (JIT load defaults to its own setting). Pi compaction must use the context
 *    the server actually holds, otherwise compaction triggers far too late.
 * 2. llama.cpp/LM Studio share one KV cache between parallel requests. When the
 *    combined load exceeds it the server returns "Context size has been exceeded."
 *    which pi treats as fatal. It is re-labelled as an overload after a jittered
 *    wait so pi's retry resumes once other requests have finished. Sizing the
 *    server (context per parallel slot) remains an operator responsibility.
 */
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

export const DEFAULT_CONTEXT_WINDOW = 32_768;
export const DEFAULT_MAX_TOKENS = 8_192;
/** Output may use at most a quarter of the window so the compaction reserve stays below the window. */
const MAX_OUTPUT_SHARE = 0.25;
const LIMITS_CACHE_MS = 30_000;
const PROBE_TIMEOUT_MS = 2_000;

export interface ModelLimitConfig {
  provider: string;
  model: string;
  baseUrl?: string;
  contextWindow?: number;
  maxTokens?: number;
}

export interface ModelLimits {
  contextWindow?: number;
  maxTokens?: number;
  /** Context loaded by the model server, when it could be read. */
  serverContextLength?: number;
}

/** Applies the server's loaded context and keeps output small enough for compaction to work. */
export function effectiveModelLimits(config: ModelLimitConfig, serverContextLength?: number): ModelLimits {
  if (!config.baseUrl) return { contextWindow: config.contextWindow, maxTokens: config.maxTokens };
  const configured = config.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  const contextWindow = serverContextLength && serverContextLength > 0 ? Math.min(configured, serverContextLength) : configured;
  const maxTokens = Math.min(
    config.maxTokens ?? DEFAULT_MAX_TOKENS,
    Math.max(1024, Math.floor(contextWindow * MAX_OUTPUT_SHARE)),
  );
  return { contextWindow, maxTokens, ...(serverContextLength ? { serverContextLength } : {}) };
}

const contextCache = new Map<string, { at: number; value?: number }>();

/** Reads LM Studio's loaded context length. Returns undefined when unknown (unloaded, other server, error). */
export async function readServerContextLength(
  config: ModelLimitConfig,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
): Promise<number | undefined> {
  if (!config.baseUrl || config.provider?.toLowerCase() !== 'lmstudio') return undefined;
  let origin: string;
  try { origin = new URL(config.baseUrl).origin; }
  catch { return undefined; }
  const url = `${origin}/api/v0/models/${config.model}`;
  const cached = contextCache.get(url);
  if (cached && now - cached.at < LIMITS_CACHE_MS) return cached.value;
  let value: number | undefined;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (res.ok) {
      const body = await res.json() as { state?: string; loaded_context_length?: unknown };
      const loaded = Number(body.loaded_context_length);
      if (body.state === 'loaded' && Number.isInteger(loaded) && loaded > 0) value = loaded;
    }
  } catch { /* unknown capacity keeps the configured limits */ }
  contextCache.set(url, { at: now, value });
  return value;
}

export function clearModelCapacityCache(): void {
  contextCache.clear();
}

export async function resolveModelLimits(config: ModelLimitConfig, fetchImpl?: typeof fetch): Promise<ModelLimits> {
  return effectiveModelLimits(config, await readServerContextLength(config, fetchImpl));
}

const SHARED_CONTEXT_EXHAUSTED = /context size has been exceeded/i;
export const CAPACITY_RETRY_PREFIX = 'Model server overloaded: shared context capacity is exhausted by concurrent requests';

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
    signal?.addEventListener('abort', done, { once: true });
  });
}

export interface CapacityBackoffOptions {
  minDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
}

type StreamFn = (model: any, context: any, options?: any) => any;

/**
 * Wraps an Agent streamFn. A shared-KV exhaustion error is delayed by a random
 * interval (so concurrent victims do not retry in lockstep) and re-labelled so
 * pi classifies it as a retryable overload instead of a terminal failure.
 */
export function withSharedContextBackoff(inner: StreamFn, options: CapacityBackoffOptions = {}): StreamFn {
  const minDelayMs = options.minDelayMs ?? 5_000;
  const maxDelayMs = options.maxDelayMs ?? 20_000;
  const random = options.random ?? Math.random;
  return async (model, context, streamOptions) => {
    const source = await inner(model, context, streamOptions);
    const out = createAssistantMessageEventStream();
    void (async () => {
      let terminal = false;
      try {
        for await (const event of source) {
          if (event.type === 'error' && SHARED_CONTEXT_EXHAUSTED.test(event.error?.errorMessage ?? '')) {
            await abortableSleep(minDelayMs + Math.floor(random() * (maxDelayMs - minDelayMs)), streamOptions?.signal);
            event.error.errorMessage = `${CAPACITY_RETRY_PREFIX} (${event.error.errorMessage})`;
          }
          if (event.type === 'done' || event.type === 'error') terminal = true;
          out.push(event);
        }
      } catch (error) {
        if (!terminal) {
          terminal = true;
          out.push({
            type: 'error',
            reason: 'error',
            error: {
              role: 'assistant', content: [], api: model?.api, provider: model?.provider, model: model?.id,
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: 'error', errorMessage: error instanceof Error ? error.message : String(error), timestamp: Date.now(),
            },
          } as any);
        }
      } finally {
        out.end();
      }
    })();
    return out;
  };
}
