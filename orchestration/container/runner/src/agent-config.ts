/**
 * Agent 設定（來自 agent.json）
 *
 * 模型 / Provider 完全由 agent.json 定義，不依賴任何 env。
 * Runner 啟動時讀取此檔，切換模型只需修改 agent.json 並重啟容器。
 *
 * ── 雲端模型（不設 baseUrl）──────────────────────────────────────────────
 *
 * GitHub Copilot（OAuth，最簡設定）：
 *   { "provider": "github-copilot", "model": "gpt-4o" }
 *
 * Anthropic（API Key 從 env 讀取）：
 *   { "provider": "anthropic", "model": "claude-opus-4-5", "apiKey": "env:ANTHROPIC_API_KEY" }
 *
 * OpenAI（直接填值，不建議進版控）：
 *   { "provider": "openai", "model": "gpt-4o", "apiKey": "sk-..." }
 *
 * ── 地端模型（設 baseUrl）────────────────────────────────────────────────
 * baseUrl 存在時 Runner 在 ModelRuntime 註冊 openai-completions 模型；
 * provider 欄位為任意識別字串（如 'vllm'/'ollama'），不需在 SDK 內建清單內。
 *
 * vLLM（不需 apiKey）：
 *   { "provider": "vllm", "model": "nvidia/Gemma-4-26B-A4B-NVFP4",
 *     "baseUrl": "http://192.0.2.10:8000/v1", "apiKey": "none",
 *     "compat": { "supportsDeveloperRole": false, "supportsStore": false } }
 *
 * Ollama（不需 apiKey）：
 *   { "provider": "ollama", "model": "llama3.1",
 *     "baseUrl": "http://host.docker.internal:11434/v1", "apiKey": "none" }
 *
 * LM Studio：
 *   { "provider": "lmstudio", "model": "my-model",
 *     "baseUrl": "http://host.docker.internal:1234/v1", "apiKey": "none" }
 */
import fs from 'fs/promises';
import path from 'path';
import type { AgentProvider, AgentSkill } from '@a2a-js/sdk';
import { AGENT_DIR } from './config.js';
import { STANDARD_MODES } from './a2a/standard-files.js';

export type AgentCardSkillConfig = Pick<AgentSkill, 'id' | 'name' | 'description'>
  & Partial<Omit<AgentSkill, 'id' | 'name' | 'description' | 'securityRequirements'>>;

export interface AgentConfig {
  id?: string;
  name?: string;
  description?: string;
  a2a?: {
    cardUrl?: string;
    version?: string;
    provider?: AgentProvider;
    skills?: AgentCardSkillConfig[];
  };
  /** Provider ID（github-copilot / anthropic / openai / groq / openrouter...） */
  provider: string;
  /** Model ID，依 provider 而定 */
  model: string;
  /**
   * 覆寫 provider 的 API base URL。
   * 地端模型填 runner 可到達的 URL，如 "http://host.docker.internal:11434/v1"。
   * 設置此欄時 Runner 會在該 Session 的 ModelRuntime 註冊模型。
   */
  baseUrl?: string;
  /**
   * API Key 設定：
   *   - 省略 / "none"      → 不傳 key（OAuth 或地端模型不需要）
   *   - "env:VAR_NAME"     → 從環境變數讀取，key 不進版控
   *   - 任何其他字串       → 直接使用（不建議放進版控）
   */
  apiKey?: string;
  /**
   * 地端模型自訂欄位（設置 baseUrl 時生效）
   *   contextWindow  資訊窗口大小（預設 32768）
   *   maxTokens      最大產出資料（預設 8192）
   *   compat         OpenAI 相容性設定（vLLM / Ollama 常需要）
   */
  contextWindow?: number;
  maxTokens?: number;
  /** OpenAI-completions 相容性設定（地端模型用） */
  compat?: {
    supportsDeveloperRole?: boolean;
    supportsReasoningEffort?: boolean;
    supportsStore?: boolean;
    supportsStrictMode?: boolean;
    supportsUsageInStreaming?: boolean;
    maxTokensField?: 'max_completion_tokens' | 'max_tokens';
  };
  thinkingLevel?: string;
  /** Optional explicit sampling overrides. Defaults are selected by task mode. */
  temperature?: number;
  topP?: number;
  tools?: string[];
  excludeTools?: string[];
  noTools?: 'all' | 'builtin';
  delegation?: {
    enabled: boolean;
    allowedTargets?: string[];
    maxParallel?: number;
  };
  allowSubagentWhenDelegated?: boolean;
}

function validateStringList(value: unknown, field: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`[agent-config] ${field} must be an array of non-empty strings`);
  }
}

function validateA2AConfig(value: unknown, configPath: string): void {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`[agent-config] a2a must be an object in ${configPath}`);
  }

  const a2a = value as Record<string, unknown>;
  if (a2a.cardUrl !== undefined) {
    if (typeof a2a.cardUrl !== 'string' || !URL.canParse(a2a.cardUrl)) {
      throw new Error('[agent-config] a2a.cardUrl must be an absolute HTTP(S) URL');
    }
    const url = new URL(a2a.cardUrl);
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:')
      || url.username
      || url.password
      || url.hash
    ) {
      throw new Error('[agent-config] a2a.cardUrl must be an absolute HTTP(S) URL');
    }
  }
  if (a2a.version !== undefined && (typeof a2a.version !== 'string' || !a2a.version.trim())) {
    throw new Error('[agent-config] a2a.version must be a non-empty string');
  }
  if (a2a.provider !== undefined) {
    const provider = a2a.provider as Record<string, unknown> | null;
    if (
      !provider
      || typeof provider !== 'object'
      || typeof provider.organization !== 'string'
      || !provider.organization.trim()
      || typeof provider.url !== 'string'
      || !URL.canParse(provider.url)
      || !['http:', 'https:'].includes(new URL(provider.url).protocol)
      || Boolean(new URL(provider.url).username || new URL(provider.url).password || new URL(provider.url).hash)
    ) {
      throw new Error('[agent-config] a2a.provider requires organization and an absolute HTTP(S) URL');
    }
  }
  if (a2a.skills === undefined) return;
  if (!Array.isArray(a2a.skills)) {
    throw new Error('[agent-config] a2a.skills must be an array');
  }

  const ids = new Set<string>();
  for (const [index, rawSkill] of a2a.skills.entries()) {
    if (!rawSkill || typeof rawSkill !== 'object' || Array.isArray(rawSkill)) {
      throw new Error(`[agent-config] a2a.skills[${index}] must be an object`);
    }
    const skill = rawSkill as Record<string, unknown>;
    for (const key of ['id', 'name', 'description']) {
      if (typeof skill[key] !== 'string' || !skill[key].trim()) {
        throw new Error(`[agent-config] a2a.skills[${index}].${key} must be a non-empty string`);
      }
    }
    const id = skill.id as string;
    if (ids.has(id)) throw new Error(`[agent-config] duplicate a2a skill id: ${id}`);
    ids.add(id);
    for (const key of ['tags', 'examples', 'inputModes', 'outputModes']) {
      validateStringList(skill[key], `a2a.skills[${index}].${key}`);
    }
    for (const key of ['inputModes', 'outputModes']) {
      const modes = skill[key];
      if (Array.isArray(modes) && modes.some(mode => !STANDARD_MODES.includes(mode))) {
        throw new Error(`[agent-config] a2a.skills[${index}].${key} must use supported MIME types: ${STANDARD_MODES.join(', ')}`);
      }
    }
  }
}

export async function loadAgentConfig(agentDir = AGENT_DIR): Promise<AgentConfig> {
  const configPath = path.join(agentDir, 'agent.json');
  let raw: string;
  try {
    raw = await fs.readFile(configPath, 'utf-8');
  } catch (e: any) {
    throw new Error(`[agent-config] Failed to read agent.json at ${configPath}: ${e.message}`);
  }
  const config = JSON.parse(raw) as AgentConfig;
  if (!config.provider) throw new Error('[agent-config] agent.json is missing required field: provider');
  if (!config.model)    throw new Error('[agent-config] agent.json is missing required field: model');
  validateStringList(config.tools, 'tools');
  validateStringList(config.excludeTools, 'excludeTools');
  if (config.noTools !== undefined && config.noTools !== 'all' && config.noTools !== 'builtin') {
    throw new Error('[agent-config] noTools must be all or builtin');
  }
  validateA2AConfig(config.a2a, configPath);
  return config;
}

/**
 * 解析 apiKey 值：
 *   undefined / "none" → undefined
 *   "env:VAR_NAME"     → required environment variable
 *   其他               → 原始字串
 */
export function resolveApiKey(apiKey: string | undefined): string | undefined {
  if (!apiKey || apiKey === 'none') return undefined;
  if (apiKey.startsWith('env:')) {
    const name = apiKey.slice(4);
    if (!name || !process.env[name]?.trim()) throw new Error(`[agent-config] Model API key environment variable ${name || '(unspecified)'} is not configured`);
    return process.env[name];
  }
  return apiKey;
}
