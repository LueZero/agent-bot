/**
 * Model Loader
 *
 * 負責：
 *   1. 建立 AuthStorage（載入 OAuth + 各 provider API key）
 *   2. 建立 ModelRegistry
 *   3. 依 agent.json 建立 Model 物件（雲端 / 地端兩條路）
 *
 * ── 雲端模型（無 baseUrl）──────────────────────────────
 *   用 SDK getModel(provider, model)，provider / model 需在 SDK 登錄表內。
 *   apiKey 優先順序：agent.json apiKey > ENV_KEY_MAP > SDK 自動偵測 env var
 *
 * ── 地端模型（有 baseUrl）──────────────────────────────
 *   直接構造 Model<'openai-completions'> 物件（vLLM / Ollama / LM Studio）。
 *   provider 欄位是識別字串（如 'vllm'/'ollama'），不需在 SDK 登錄。
 *   apiKey: 'none' → 存入 'local-no-auth' placeholder，避免 SDK 找不到 auth。
 */
import os from 'os';
import path from 'path';
import { getModel } from '@earendil-works/pi-ai';
import { AuthStorage, ModelRegistry } from '@earendil-works/pi-coding-agent';
import type { AgentConfig } from './agent-config.js';
import { resolveApiKey } from './agent-config.js';
import { AGENT_ID } from './config.js';

export const PI_AUTH_PATH = path.join(os.homedir(), '.pi', 'agent', 'auth.json');

/** 已知雲端 provider 環境變數對應表（後備；agent.json apiKey 優先） */
const ENV_KEY_MAP: Record<string, string> = {
  anthropic:  'ANTHROPIC_API_KEY',
  openai:     'OPENAI_API_KEY',
  google:     'GEMINI_API_KEY',
  deepseek:   'DEEPSEEK_API_KEY',
  groq:       'GROQ_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  xai:        'XAI_API_KEY',
  mistral:    'MISTRAL_API_KEY',
};

export function buildAuthStorage(config: AgentConfig): AuthStorage {
  const auth = AuthStorage.create(PI_AUTH_PATH);
  const key  = resolveApiKey(config.apiKey);

  if (key) {
    // agent.json 明確設定了 key（env:VAR 或直接值）
    auth.setRuntimeApiKey(config.provider, key);
  } else if (config.baseUrl) {
    // 地端模型：apiKey 為 none / 未設定
    // 存入 placeholder，讓 SDK 不會嘗試讀取 env var 或 OAuth 而報錯
    // vLLM / Ollama 通常忽略 Authorization header 或接受任意值
    auth.setRuntimeApiKey(config.provider, 'local-no-auth');
  }
  // else：雲端 OAuth（github-copilot 等），auth.json 已有 token，不需額外設定

  // 其他已知雲端 provider 從 env 補充（允許同一 runner 多 provider 工具切換）
  for (const [provider, envVar] of Object.entries(ENV_KEY_MAP)) {
    if (provider === config.provider) continue; // 已處理，跳過
    const val = process.env[envVar];
    if (val) auth.setRuntimeApiKey(provider, val);
  }

  return auth;
}

export function buildModelRegistry(auth: AuthStorage): ModelRegistry {
  return ModelRegistry.create(auth);
}

export function loadModel(config: AgentConfig, registry?: ModelRegistry): ReturnType<typeof getModel> | undefined {
  // ── 地端模型（baseUrl 存在）─────────────────────────────────────────────────
  // 直接構造 Model<'openai-completions'>，不經過 SDK 模型登錄查詢
  // 參考：https://github.com/earendil-works/pi/tree/main/packages/ai#custom-models
  if (config.baseUrl) {
    // reasoning: true 表示此模型支援 thinking 模式。
    // 設為 true 後，pi SDK 才會依 thinkingLevel 送出 enable_thinking 參數給 LM Studio。
    // 規則：agent.json 有設 thinkingLevel（且非 "off"）→ true；否則 false（不送 thinking 參數）
    const hasThinking = !!config.thinkingLevel && config.thinkingLevel !== 'off';
    // LM Studio's OpenAI-compatible chat endpoint expects max_tokens.
    // The upstream SDK otherwise defaults unknown endpoints to
    // max_completion_tokens, which LM Studio may ignore and then generate
    // until the context window is exhausted.
    const compat = {
      ...config.compat,
      ...(config.provider.toLowerCase() === 'lmstudio' && !config.compat?.maxTokensField
        ? { maxTokensField: 'max_tokens' as const }
        : {}),
    };
    const customModel = {
      id:            config.model,
      name:          config.model,
      api:           'openai-completions' as const,
      provider:      config.provider,
      baseUrl:       config.baseUrl,
      reasoning:     hasThinking,
      input:         ['text'] as Array<'text' | 'image'>,
      cost:          { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: config.contextWindow ?? 32768,
      maxTokens:     config.maxTokens     ?? 8192,
      ...(Object.keys(compat).length > 0 ? { compat } : {}),
    };
    console.log(`[runner:${AGENT_ID}] model(local)=${config.provider}/${config.model} → ${config.baseUrl}`);
    return customModel as any;
  }

  // ── 雲端模型（無 baseUrl）─────────────────────────────────────────────────
  // 優先用 ModelRegistry.find()，它已套用 modifyModels（例如 Copilot Business 的
  // proxy-ep → api.business.githubcopilot.com）。
  // fallback 才用 SDK getModel()（個人版或未設定 OAuth 的情況）。
  if (registry) {
    const registryModel = registry.find(config.provider as any, config.model as any);
    if (registryModel) {
      console.log(`[runner:${AGENT_ID}] model(cloud)=${config.provider}/${config.model} → ${(registryModel as any).baseUrl ?? 'sdk-default'}`);
      return registryModel as any;
    }
  }

  const model = getModel(config.provider as any, config.model as any);
  if (!model) {
    throw new Error(`[model-loader] Unknown provider/model: ${config.provider}/${config.model}. Check agent.json provider and model fields.`);
  }
  console.log(`[runner:${AGENT_ID}] model(cloud)=${config.provider}/${config.model}`);
  return model;
}
