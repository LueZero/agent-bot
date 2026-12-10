/**
 * Session Manager
 *
 * 管理 in-memory session 生命週期：建立、還原、刪除。
 * 每個 session 包含 AgentSession（由 pi-coding-agent 管理對話歷史）
 * 及後設資料（userId、時間戳）。
 *
 * 依賴項透過 initSessionManager() 在啟動時注入，
 * 避免模組間循環依賴。
 */
import fs from 'fs/promises';
import path from 'path';
import { createRequire } from 'module';
import {
  createAgentSession,
  SessionManager as JsonlSessionManager,
  SettingsManager,
  DefaultResourceLoader,
} from '@earendil-works/pi-coding-agent';
import { cleanupSessionResources } from '@earendil-works/pi-ai';
import type {
  AgentSession,
  ToolDefinition,
  ExtensionFactory,
} from '@earendil-works/pi-coding-agent';
import { loadAgentConfig } from './agent-config.js';
import type { AgentConfig } from './agent-config.js';
import { SecureResourceLoader } from './secure-resource-loader.js';
import { OperationalResourceLoader } from './operational-resource-loader.js';
import { buildModelRuntime, loadModel, prepareSubagentChildRuntime } from './model-loader.js';
import { resolveModelLimits, withSharedContextBackoff } from './model-capacity.js';
import { estimateConversationTokens } from './context-guard.js';
import { loadCustomTools } from './tools/loader.js';
import type { ToolAttachment } from './input-attachments.js';
import { AGENT_ID, SESSIONS_DIR, STORAGE_DOMAIN_ID } from './config.js';
import { type StorageBinding } from './shared-storage.js';
import { normalizeMaxParallel } from './utils/delegation-limits.js';
import { managedSubagentTool } from './tools/managed-subagent.js';
import { getPromptExecution } from './services/prompt-execution.service.js';
import os from 'node:os';
import { ensureUserAgentDir, userAgentDir } from './workspace-layout.js';
import { agentLog, logFullProviderRequest } from './logger.js';
import {
  LOOP_POLICY,
  stableToolArgs,
  SAMPLING_BY_TASK_MODE,
  OUTPUT_TOKEN_LIMITS_BY_TASK_MODE,
  calculateReservedContextTokens,
  repeatedCallPattern,
  type PromptRunState,
} from './runtime-policy.js';
import { makePublicProgressExtension } from './response-policy/public-progress-extension.js';
import { makeFinalResponseGuardExtension } from './response-policy/final-response-guard-extension.js';
export { beginPromptRun, endPromptRun } from './runtime-policy.js';

// ── pi-subagents extension path（自動偵測：安裝即生效）─────────────────────────────
const _req = createRequire(import.meta.url);
const configuredDepth = process.env.PI_SUBAGENT_MAX_DEPTH ?? '1';
if (!/^\d+$/.test(configuredDepth)) throw new Error('PI_SUBAGENT_MAX_DEPTH must be a nonnegative integer');
process.env.PI_SUBAGENT_MAX_DEPTH = String(Math.min(1, Number(configuredDepth)));
const piSubagentsDir = (() => {
  try {
    return path.dirname(_req.resolve('pi-subagents/package.json'));
  } catch {
    return undefined; // 未安裝時静默略過
  }
})();

// ── Types ─────────────────────────────────────────────────────────────────────

export interface SessionEntry {
  session: AgentSession;
  userId: string;
  verifiedAccount?: string;
  storageUserId?: string;
  mode: 'direct' | 'delegated' | 'legacy' | 'a2a';
  parentSessionId?: string;
  parentAgentId?: string;
  delegationCapability?: string;
  createdAt: number;
  lastUsedAt: number;
  /** SettingsManager instance；壓縮參數在 Session 建立時設定，地端模型於每次 prompt 前依伺服器實際 context 校正。 */
  sm?: SettingsManager;
  /** Effective model limits（已依模型伺服器實際載入的 context 收斂），供壓縮與 context 預算使用 */
  agentConfig?: { contextWindow?: number; maxTokens?: number };
  /** 地端模型的原始 agent.json 設定；每次 prompt 前用來重新核對伺服器實際 context 與 subagent 子程序模型設定 */
  modelConfig?: AgentConfig;
  /**
   * 估算 tool definitions + system prompt 的 token overhead。
   * 由每次正常 done 事件反推：toolsAndSysOverhead =
   * (usage.input + cacheRead + cacheWrite) - estimateTokens(msgsBeforeAsst)
   * 用於 estimatePostCompactionTokens 取代不精確的 sysPrompt.length/4。
   * 對中文對話尤其重要：chars/4 估算嚴重低估，此值從實際 LLM 用量反推更準確。
   */
  toolsAndSysOverhead?: number;
  /** Only exists while one prompt is actively running. Never persists across prompts. */
  promptRun?: PromptRunState;
}


interface SessionDeps {
  /** Canonical deployment source. Resources load directly from here, independently of user cwd. */
  sourceAgentDir: string;
  /** 工廠函式：為每個 session 建立專屬工具組（含 delegate_agent / delegate_parallel + link_file） */
  makeToolsForSession: (
    sessionId: string,
    userId: string,
    mode: SessionEntry['mode'],
    delegation: { enabled: boolean; maxParallel: number },
  ) => ToolDefinition[];
}

// ── In-memory store ───────────────────────────────────────────────────────────

const _sessions = new Map<string, SessionEntry>();
let _deps: SessionDeps | null = null;

export function initSessionManager(deps: SessionDeps): void {
  _deps = deps;
}

export const sessions = _sessions; // read-only reference for health endpoint

export function getSession(id: string): SessionEntry | undefined       { return _sessions.get(id); }
export function hasSession(id: string): boolean                        { return _sessions.has(id); }
export function deleteSession(id: string): void                        { _sessions.delete(id); }
export function sessionCount(): number                                 { return _sessions.size; }
export function setSessionDelegationCapability(id: string, capability?: string): void {
  const entry = _sessions.get(id);
  if (entry) entry.delegationCapability = capability;
}
export function getSessionDelegationCapability(id: string): string | undefined {
  return _sessions.get(id)?.delegationCapability;
}

function makePromptLoopGuardExtension(
  sessionId: string,
  getRun: () => PromptRunState | undefined,
  samplingOverrides: { temperature?: number; topP?: number; maxTokens?: number },
): ExtensionFactory {
  return (pi) => {
    pi.on('before_agent_start', async (event) => {
      const run = getRun();
      if (!run) return;
      const options = event.systemPromptOptions as unknown as Record<string, unknown>;
      agentLog('INFO', sessionId, JSON.stringify({
        event: 'prompt_start',
        promptChars: run.promptChars,
        systemPromptChars: event.systemPrompt.length,
        systemPromptSections: Object.keys(options).filter(key => options[key] !== undefined).sort(),
        taskMode: run.taskMode,
        verificationExpected: run.verificationExpected,
      }));
    });
    pi.on('before_provider_request', async (event) => {
      getPromptExecution(sessionId)?.modelRequest();
      const run = getRun();
      const payload = event.payload as Record<string, unknown> | undefined;
      if (!run || !payload || typeof payload !== 'object') return;
      const defaults = SAMPLING_BY_TASK_MODE[run.taskMode];
      const temperature = samplingOverrides.temperature ?? defaults.temperature;
      const topP = samplingOverrides.topP ?? defaults.topP;
      const taskOutputLimit = OUTPUT_TOKEN_LIMITS_BY_TASK_MODE[run.taskMode];
      const configuredLimit = samplingOverrides.maxTokens ?? taskOutputLimit;
      const tokenField = ['max_tokens', 'max_completion_tokens', 'max_output_tokens']
        .find(field => typeof payload[field] === 'number');
      const payloadLimit = tokenField ? payload[tokenField] as number : configuredLimit;
      const maxTokens = Math.min(taskOutputLimit, configuredLimit, payloadLimit);
      agentLog('INFO', sessionId, JSON.stringify({
        event: 'provider_request',
        turn: run.turnCount + 1,
        messageCount: Array.isArray(payload.messages) ? payload.messages.length : undefined,
        toolCount: Array.isArray(payload.tools) ? payload.tools.length : 0,
        taskMode: run.taskMode,
        temperature,
        topP,
        maxTokens,
        tokenField: tokenField ?? 'provider-managed',
      }));
      // This hook sees the final provider-specific payload. Only rewrite fields
      // that the provider adapter already emitted; injecting OpenAI field names
      // into Anthropic/Google/Responses payloads can make cloud APIs reject them.
      const finalPayload = { ...payload };
      if (tokenField) finalPayload[tokenField] = maxTokens;
      if (Object.prototype.hasOwnProperty.call(payload, 'temperature')) finalPayload.temperature = temperature;
      if (Object.prototype.hasOwnProperty.call(payload, 'top_p')) finalPayload.top_p = topP;
      if (Object.prototype.hasOwnProperty.call(payload, 'topP')) finalPayload.topP = topP;
      try {
        logFullProviderRequest(sessionId, run.turnCount + 1, finalPayload);
      } catch (err: any) {
        agentLog('ERROR', sessionId, `provider_request_log:failed ${err.message}`);
      }
      return finalPayload;
    });
    pi.on('tool_call', async (event) => {
        const run = getRun();
        if (!run) return;

        if (run.abortReason) {
          return {
            block: true,
            reason: `This prompt is paused by policy (${run.abortReason}). Report progress and wait for the user to confirm continuation in a new prompt.`,
          };
        }

        run.toolCallCount++;
        const key = `${event.toolName}:${stableToolArgs(event.input ?? {})}`;
        agentLog('INFO', sessionId, JSON.stringify({
          event: 'tool_call', turn: run.turnCount + 1, index: run.toolCallCount,
          tool: event.toolName, arguments: stableToolArgs(event.input ?? {}).slice(0, 500),
        }));
        if (run.toolCallCount > LOOP_POLICY.maxToolCallsPerPrompt) {
          run.abortReason = 'MAX_TOOL_CALLS';
          agentLog('ERROR', sessionId,
            `loop_guard:block reason=${run.abortReason} calls=${run.toolCallCount}`);
          return {
            block: true,
            reason: `本次任務已達工具呼叫上限 ${LOOP_POLICY.maxToolCallsPerPrompt}，請停止呼叫工具並回報目前結果。`,
          };
        }

        // Repetition is initially a recoverable intervention, not a terminal
        // abort. A different tool/argument means the Agent reflected and may
        // continue in this prompt. Repeating the blocked action eventually
        // escalates to a policy pause.
        if (run.loopRecoveryReason) {
          if (run.loopRecoveryBlockedKeys.includes(key)) {
            run.loopRecoveryViolations++;
            if (run.loopRecoveryViolations >= LOOP_POLICY.maxRecoveryViolations) {
              run.abortReason = run.loopRecoveryReason;
              agentLog('ERROR', sessionId,
                `loop_guard:pause_after_ignored_recovery reason=${run.abortReason} violations=${run.loopRecoveryViolations}`);
              return {
                block: true,
                reason: `The previous loop-recovery instruction was ignored ${run.loopRecoveryViolations} times. Stop tool use, report progress, and wait for a new prompt.`,
              };
            }
            return {
              block: true,
              reason: `This exact action is still blocked after ${run.loopRecoveryReason}. Reflect on the result and use a different tool or materially different arguments; this prompt may continue.`,
            };
          }
          agentLog('INFO', sessionId,
            `loop_guard:recovered previous=${run.loopRecoveryReason} nextTool=${event.toolName}`);
          run.loopRecoveryReason = undefined;
          run.loopRecoveryBlockedKeys = [];
          run.loopRecoveryViolations = 0;
          run.consecutiveErrorKey = '';
          run.consecutiveErrorCount = 0;
          run.repeatedCallCounts.clear();
          run.recentCallKeys = [];
        }

        run.recentCallKeys.push(key);
        const maxHistory = LOOP_POLICY.maxRepeatedPatternLength * LOOP_POLICY.maxPatternRepeats;
        if (run.recentCallKeys.length > maxHistory)
          run.recentCallKeys.splice(0, run.recentCallKeys.length - maxHistory);
        const callPattern = repeatedCallPattern(run.recentCallKeys);
        if (callPattern && callPattern.patternLength > 1) {
          run.loopRecoveryReason = 'REPEATED_CALL_PATTERN';
          run.loopRecoveryBlockedKeys = [
            ...new Set(run.recentCallKeys.slice(-callPattern.patternLength)),
          ];
          run.loopRecoveryViolations = 0;
          run.recentCallKeys = [];
          run.repeatedCallCounts.clear();
          agentLog('WARN', sessionId,
            `loop_guard:intervene reason=${run.loopRecoveryReason} patternLength=${callPattern.patternLength} repeats=${callPattern.repeats}`);
          return {
            block: true,
            reason: `Detected a repeated tool-call cycle (${callPattern.repeats} repetitions). This call was blocked, but the prompt may continue: reflect on why it is not progressing and use a different tool, materially different arguments, or finish from existing evidence.`,
          };
        }
        const previousKey = run.recentCallKeys.at(-2);
        if (previousKey !== key) run.repeatedCallCounts.clear();
        const repeated = (run.repeatedCallCounts.get(key) ?? 0) + 1;
        run.repeatedCallCounts.set(key, repeated);
        if (repeated >= LOOP_POLICY.maxIdenticalCalls) {
          run.loopRecoveryReason = 'REPEATED_IDENTICAL_CALL';
          run.loopRecoveryBlockedKeys = [key];
          run.loopRecoveryViolations = 0;
          run.recentCallKeys = [];
          run.repeatedCallCounts.clear();
          agentLog('WARN', sessionId,
            `loop_guard:intervene reason=${run.loopRecoveryReason} tool=${event.toolName} repeated=${repeated}`);
          return {
            block: true,
            reason: '完全相同的工具與參數已連續執行過。本次呼叫已阻擋，但目前 prompt 可繼續：請反思結果、改用其他工具或實質不同的參數。',
          };
        }
    });
  };
}

/**
 * 更新 entry.toolsAndSysOverhead，供監控與壓縮後 context 估算使用。
 *
 * 問題背景：session 初始化時 keepRecentTokens 以 sysPrompt.length/4 計算，
 * 但 tool definitions（約 6,000 tokens）不在 systemPrompt 中，導致 overhead
 * 被低估，keepRecentTokens 被高估 → 壓縮後 context 仍接近 threshold → 壓縮效果差。
 *
 * 不直接修改 SettingsManager 私有欄位；壓縮設定由 createSession 與 refreshModelLimits 透過公開 API 設定。
 *
 * @param entry     SessionEntry（含 session 和 sm 參照）
 * @param overhead  tool_definitions + sysPrompt 的合計 token 數（從 provider prompt usage 反推）
 * @param sm        SettingsManager instance（由 createSession 建立，entry 不直接保存）
 * @param agentConfig 含 contextWindow / maxTokens
 * @param sessionId 僅用於 log
 */
export function applyOverheadToEntry(
  entry: SessionEntry,
  overhead: number,
  _sm: SettingsManager,
  agentConfig: { contextWindow?: number; maxTokens?: number },
  sessionId: string,
): void {
  if (overhead <= 0) return;
  const prevOverhead = entry.toolsAndSysOverhead;
  entry.toolsAndSysOverhead = overhead;

  if (prevOverhead !== overhead) {
    agentLog('INFO', sessionId,
      `context:overhead:updated overhead=${overhead} ctxWindow=${agentConfig.contextWindow ?? '-'} maxTokens=${agentConfig.maxTokens ?? '-'}`);
  }
}

function compactionSettings(contextWindow: number, maxTokens: number) {
  return {
    reserveTokens: calculateReservedContextTokens(contextWindow, maxTokens),
    keepRecentTokens: Math.max(4096, Math.floor(contextWindow * 0.10)),
  };
}

/**
 * LM Studio 會卸載閒置模型並以自身預設 context 重新 JIT 載入；每次 prompt 前重新核對，
 * 讓長壽 Session 的壓縮門檻與模型輸出上限跟著伺服器實際載入的 context 調整。
 */
export async function refreshModelLimits(entry: SessionEntry, sessionId: string): Promise<void> {
  if (!entry.modelConfig) return;
  const limits = await resolveModelLimits(entry.modelConfig);
  const current = entry.agentConfig ?? {};
  if (!limits.contextWindow || !limits.maxTokens) return;
  if (limits.contextWindow === current.contextWindow && limits.maxTokens === current.maxTokens) return;
  agentLog('WARN', sessionId,
    `model:limits:changed from=${current.contextWindow ?? '-'}/${current.maxTokens ?? '-'} to=${limits.contextWindow}/${limits.maxTokens} serverContext=${limits.serverContextLength ?? 'unknown'}`);
  entry.agentConfig = { contextWindow: limits.contextWindow, maxTokens: limits.maxTokens };
  const model = (entry.session as any).model;
  if (model?.baseUrl) {
    model.contextWindow = limits.contextWindow;
    model.maxTokens = limits.maxTokens;
  }
  entry.sm?.applyOverrides({ compaction: compactionSettings(limits.contextWindow, limits.maxTokens) });
  if (_deps) {
    await prepareSubagentChildRuntime(_deps.sourceAgentDir, { ...entry.modelConfig, contextWindow: limits.contextWindow, maxTokens: limits.maxTokens })
      .catch((error) => agentLog('WARN', sessionId, `subagent:runtime:refresh-failed ${(error as Error).message}`));
  }
}

/**
 * 從 session.messages 反推 toolsAndSysOverhead 並套用到 entry。
 *
 * 找壓縮邊界後最後一筆有效 assistant prompt usage，計算：
 *   promptTokens = input + cacheRead + cacheWrite
 *   overhead = promptTokens - estimateTokens(msgsBeforeAsst)
 * 再呼叫 applyOverheadToEntry 更新 entry，供監控與壓縮後 token 估算使用。
 *
 * 統一在兩個路徑使用：
 *   1. session resume 時（isResume=true）
 *   2. 每次正常 prompt done 事件後
 */
export function recalcOverheadFromSession(entry: SessionEntry, session: any, sessionId: string, logPrefix = 'compaction:overhead'): void {
  const msgs: any[] = session.messages ?? [];
  // 取壓縮邊界（若有），只用邊界之後的 assistant，避免用壓縮前舊值
  const compactionIdx = msgs.reduce(
    (best: number, m: any, i: number) => m.role === 'compactionSummary' ? i : best, -1
  );
  for (let i = msgs.length - 1; i > compactionIdx; i--) {
    const m = msgs[i] as any;
    if (m.role === 'assistant' && m.usage && m.stopReason !== 'aborted' && m.stopReason !== 'error') {
      const msgsBeforeAsst = msgs.slice(0, i);
      const preMsgEst = estimateConversationTokens(msgsBeforeAsst);
      const promptTokens = (m.usage.input ?? 0) + (m.usage.cacheRead ?? 0) + (m.usage.cacheWrite ?? 0);
      const overhead = promptTokens - preMsgEst;
      agentLog('INFO', sessionId, `${logPrefix} promptTokens=${promptTokens} msgEst=${preMsgEst} overhead=${overhead}`);
      if (entry.sm && entry.agentConfig) {
        applyOverheadToEntry(entry, overhead, entry.sm, entry.agentConfig, sessionId);
      } else if (overhead > 0) {
        entry.toolsAndSysOverhead = overhead;
      }
      break;
    }
  }
}

const _sessionAttachments = new Map<string, ToolAttachment[]>();

/** 在每次 /prompt 呼叫開始時儲存本次附件；無附件時清除。*/
export function setSessionAttachments(sessionId: string, attachments: ToolAttachment[]): void {
  if (attachments.length > 0) _sessionAttachments.set(sessionId, attachments);
  else _sessionAttachments.delete(sessionId);
}

/** delegate tool 讀取目前 session 的附件 fileId。*/
export function getSessionAttachments(sessionId: string): ToolAttachment[] {
  return _sessionAttachments.get(sessionId) ?? [];
}

// ── Core operations ───────────────────────────────────────────────────────────

export async function createSession(
  sessionId: string,
  userId: string,
  options: { mode?: SessionEntry['mode']; parentSessionId?: string; parentAgentId?: string; storageBinding?: StorageBinding } = {},
): Promise<SessionEntry> {
  if (!_deps) throw new Error('[SessionManager] not initialized — call initSessionManager() first');

  try { cleanupSessionResources(sessionId); } catch { /* ignore */ }

  // 每個 session 有獨立子目錄，前景 subagent 的子 session（subagent-runs/）會落在其中
  // 刪除 session 時 recursive delete {sessionId}/ 即可清除所有相關產物
  const sessionDir   = path.join(SESSIONS_DIR, sessionId);
  const sessionFile  = path.join(sessionDir, `${sessionId}.jsonl`);
  const metaFile     = path.join(sessionDir, `${sessionId}.meta.json`);
  if (options.storageBinding && (options.storageBinding.storageDomainId !== STORAGE_DOMAIN_ID || !options.storageBinding.storageUserId)) throw new Error('Storage binding does not match this Runner');
  const storageUserId = options.storageBinding?.storageUserId ?? userId;
  const workspaceDir = userAgentDir(storageUserId);
  const agentDir = _deps.sourceAgentDir;

  await fs.mkdir(sessionDir,    { recursive: true });
  const mode = options.mode ?? 'direct';
  try {
    const previous = JSON.parse(await fs.readFile(metaFile, 'utf8')) as { userId: string; storageUserId?: string; mode?: string; parentSessionId?: string; parentAgentId?: string };
    if (previous.userId !== userId || (previous.mode ?? 'direct') !== mode
      || previous.parentSessionId !== options.parentSessionId || previous.parentAgentId !== options.parentAgentId
      || (previous.storageUserId ?? previous.userId) !== storageUserId) {
      throw new Error('Session identity or mode does not match persisted history');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await ensureUserAgentDir(storageUserId, _deps.sourceAgentDir);
  {
    const configFile = path.join(process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), '.pi', 'agent'), 'extensions', 'subagent', 'config.json');
    try {
      const config = JSON.parse(await fs.readFile(configFile, 'utf8')) as { forceTopLevelAsync?: boolean; intercomBridge?: { mode?: string } };
      if (config.forceTopLevelAsync || (mode === 'delegated' && config.intercomBridge?.mode && config.intercomBridge.mode !== 'off')) {
        throw new Error('Managed foreground subagents require forceTopLevelAsync=false; delegated sessions also require intercomBridge disabled');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  await fs.writeFile(metaFile, JSON.stringify({
    userId, storageUserId, sessionId, mode, parentSessionId: options.parentSessionId, parentAgentId: options.parentAgentId,
  }), 'utf-8');

  // Load the allowlist before composing operational hints. A model must never be
  // instructed to call a tool that this agent does not actually expose.
  const agentConfig = await loadAgentConfig(agentDir);
  if (agentConfig.tools?.some(name => name.includes('*') || /^[+-]/.test(name))) {
    throw new Error('tools must contain exact tool names, not Pi patterns or modifiers');
  }
  let entryRef: SessionEntry | undefined;
  const freshTools = await loadCustomTools(agentDir, () => entryRef?.verifiedAccount, () => getSessionAttachments(sessionId));
  const delegation = {
    enabled: agentConfig.delegation?.enabled === true,
    maxParallel: normalizeMaxParallel(agentConfig.delegation?.maxParallel),
  };
  const customTools = [
    ..._deps.makeToolsForSession(sessionId, storageUserId, mode, delegation),
    ...freshTools,
  ];
  // Delegation tools are derived from mode + agent.json delegation, never from the raw tools list.
  const allowedTools = new Set(agentConfig.tools ?? []);
  for (const removed of ['read_shared_file', 'write_workspace_file', 'link_workspace_file']) allowedTools.delete(removed);
  if (!agentConfig.noTools) allowedTools.add('link_file');
  allowedTools.delete('delegate_agent');
  allowedTools.delete('delegate_parallel');
  allowedTools.delete('list_agents');
  allowedTools.delete('delegate_status');
  if (mode === 'delegated') {
    allowedTools.delete('subagent');
    allowedTools.add('delegate_status');
  } else if (mode === 'direct' && delegation.enabled) {
    allowedTools.add('delegate_agent');
    allowedTools.add('list_agents');
    if (delegation.maxParallel >= 2) allowedTools.add('delegate_parallel');
  }
  if (mode === 'a2a') allowedTools.delete('subagent');
  if (mode === 'delegated' && agentConfig.tools?.includes('subagent') && agentConfig.allowSubagentWhenDelegated !== false) {
    allowedTools.add('subagent');
  }
  if (agentConfig.noTools === 'all') {
    allowedTools.clear();
  } else if (agentConfig.noTools === 'builtin') {
    for (const name of ['read', 'bash', 'powershell', 'edit', 'write', 'grep', 'find', 'ls']) allowedTools.delete(name);
  }
  for (const name of agentConfig.excludeTools ?? []) allowedTools.delete(name);
  const loopGuardExtension = makePromptLoopGuardExtension(
    sessionId,
    () => entryRef?.promptRun,
    { temperature: agentConfig.temperature, topP: agentConfig.topP, maxTokens: agentConfig.maxTokens },
  );
  const publicProgressExtension = makePublicProgressExtension(
    () => entryRef?.promptRun,
  );
  const finalResponseGuardExtension = makeFinalResponseGuardExtension(
    sessionId,
    () => entryRef?.promptRun,
  );
  const readSourcePrompt = (name: string) => fs.readFile(path.join(agentDir, name), 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
  const [instructions, sourceSystem, sourceAppend] = await Promise.all(['AGENTS.md', 'SYSTEM.md', 'APPEND_SYSTEM.md'].map(readSourcePrompt));
  const loader = new SecureResourceLoader(new OperationalResourceLoader(new DefaultResourceLoader({
    cwd: workspaceDir,
    agentDir,
    settingsManager: SettingsManager.inMemory(),
    noContextFiles: true,
    // Disable SDK discovery of uploaded .pi/SYSTEM.md and APPEND_SYSTEM.md.
    systemPrompt: sourceSystem,
    appendSystemPrompt: sourceAppend ? [sourceAppend] : [],
    agentsFilesOverride: () => ({ agentsFiles: instructions ? [{ path: path.join(agentDir, 'AGENTS.md'), content: instructions }] : [] }),
    noSkills: true,
    additionalSkillPaths: [path.join(agentDir, 'skills')],
    noPromptTemplates: true,
    additionalPromptTemplatePaths: [path.join(agentDir, 'prompts')],
    noExtensions: true,
    noThemes: true,
    disabledBuiltinExtensions: ['mcp'],
    extensionFactories: [
      loopGuardExtension,
      publicProgressExtension,
      finalResponseGuardExtension,
    ],
    // 若 pi-subagents 已安裝（/app/node_modules/pi-subagents），自動載入 subagent 工具
    ...(piSubagentsDir && (mode !== 'delegated' || agentConfig.allowSubagentWhenDelegated !== false)
      ? { additionalExtensionPaths: [piSubagentsDir] }
      : {}),
  }), [...allowedTools], {
    userId,
    workspaceDir,
    canonicalAgentDir: _deps.sourceAgentDir,
  }));
  await loader.reload();
  if (allowedTools.has('subagent')) {
    const extensions = loader.getExtensions();
    const registered = extensions.extensions.flatMap(extension => {
      const tool = extension.tools.get('subagent');
      return tool ? [tool] : [];
    });
    if (!registered.length) throw new Error(`pi-subagents failed to load: ${extensions.errors.map(error => error.error).join('; ') || 'package not installed'}`);
    for (const tool of registered) tool.definition = managedSubagentTool(tool.definition, sessionId, delegation.maxParallel, mode === 'delegated');
  }

  // 判斷是建立還是續接
  let isResume = false;
  try {
    // Opening an empty file makes Pi persist the header even before the first turn.
    await fs.writeFile(sessionFile, '', { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    isResume = true;
  }
  agentLog('INFO', sessionId, isResume ? `session:resume user=${userId}` : `session:create user=${userId}`);

  const sessionManager = JsonlSessionManager.open(sessionFile, sessionDir, workspaceDir);

  // 每次新 session 從磁碟重新讀取 agent.json 與 tools/
  // 修改 agent.json（model / maxTokens / provider）或新增/修改自訂工具後，
  // 開新對話即可生效，不需重建或重啟容器。
  // AGENTS.md / skills / prompts 在此建立 AgentSession 時讀取並交給 ResourceLoader；
  // 已快取的 Session 不會在每輪 prompt 自動重新讀取磁碟上的角色內容。
  // Local servers may hold a smaller context than agent.json declares; compaction
  // must be planned against the context the server actually loaded.
  const modelLimits   = await resolveModelLimits(agentConfig);
  if (modelLimits.contextWindow !== agentConfig.contextWindow || modelLimits.maxTokens !== agentConfig.maxTokens) {
    agentLog('WARN', sessionId,
      `model:limits:clamped configured=${agentConfig.contextWindow ?? '-'}/${agentConfig.maxTokens ?? '-'} effective=${modelLimits.contextWindow}/${modelLimits.maxTokens} serverContext=${modelLimits.serverContextLength ?? 'unknown'}`);
  }
  const effectiveConfig = { ...agentConfig, contextWindow: modelLimits.contextWindow, maxTokens: modelLimits.maxTokens };
  const modelRuntime = await buildModelRuntime(effectiveConfig, agentDir);
  const model = loadModel(effectiveConfig, modelRuntime);
  modelRuntime.streamSimple = withSharedContextBackoff(modelRuntime.streamSimple.bind(modelRuntime));
  await prepareSubagentChildRuntime(agentDir, effectiveConfig);

  // ── SettingsManager ───────────────────────────────────────────────────────
  // 官方設計（docs/compaction.md）：
  //   reserveTokens  = LLM 輸出空間（系統提示已含在 provider prompt usage）
  //   keepRecentTokens = 從最新訊息往回累加到此 token 數為止（保留不壓縮的部分）
  //   threshold = contextWindow - reserveTokens
  //   壓縮後 context = systemPrompt + summary + keptRecent
  //                  必須 < threshold，否則下一輪立刻再觸發壓縮
  //
  // 有明確 contextWindow 的模型以保守公式初始化；地端模型取 agent.json 與伺服器實際載入 context 的較小值。
  // 雲端模型（無 contextWindow）使用 library default（reserveTokens=16384, keepRecentTokens=20000）。
  const ctxWindowForSm = modelLimits.contextWindow;
  const smMaxTokens    = modelLimits.maxTokens ?? 8192;
  // reserveTokens：留足 LLM 輸出空間 + 多輪 tool-call 緩衝。
  //
  // 問題一：pi 壓縮在完整 agent run 結束後與下一次 prompt 開頭檢查，
  //   不會介入同一 agent run 內部的 tool-call → tool-result → 下一 model turn。
  //   子代理人在獨立 child session 執行，不佔用 parent context，
  //   但 parent LLM 本身仍需兩輪：turn N（決定呼叫工具）→ turn N+1（處理結果回應）。
  //   這兩輪之間無壓縮機會，若 context 已接近 contextWindow 就會在 N+1 爆炸。
  //
  // 問題二：estimateTokens 以 length/4 計算，適用英文，但中文約 1-2 char/token。
  //   pi 估算的「context 大小」只有 LLM 實際 token 數的 1/4 ～ 1/2，
  //   導致 pi 認為尚未到 threshold 時，LLM 已超過 contextWindow。
  //
  // 解法：對 ≤ 32K 模型保留至少 contextWindow 的 30% 作為 buffer，
  //   使壓縮後的 context（estimated）足夠小，即使乘上中文修正係數也不超窗。
  const smReserveTokens = ctxWindowForSm
    ? calculateReservedContextTokens(ctxWindowForSm, smMaxTokens)
    : undefined;
  const sm = SettingsManager.inMemory(
    ctxWindowForSm && smReserveTokens
      ? { compaction: compactionSettings(ctxWindowForSm, smMaxTokens) }
      : {}
  );
  sm.setTransport('sse');
  if (agentConfig.thinkingLevel)
    sm.setDefaultThinkingLevel(agentConfig.thinkingLevel as any);

  const { session } = await createAgentSession({
    cwd:             workspaceDir,
    agentDir,
    resourceLoader:  loader,
    sessionManager,
    modelRuntime,
    settingsManager: sm,
    model,
    tools: [...allowedTools],
    ...(agentConfig.excludeTools   ? { excludeTools: agentConfig.excludeTools } : {}),
    ...(agentConfig.noTools        ? { noTools: agentConfig.noTools }     : {}),
    ...(customTools.length         ? { customTools }                      : {}),
  });

  const entry: SessionEntry = {
    session,
    userId,
    storageUserId,
    mode,
    parentSessionId: options.parentSessionId,
    parentAgentId: options.parentAgentId,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    sm,
    agentConfig: { contextWindow: modelLimits.contextWindow, maxTokens: modelLimits.maxTokens },
    modelConfig: agentConfig.baseUrl ? agentConfig : undefined,
  };
  entryRef = entry;

  // ── Loop guard（透過 session.subscribe 實作）──────────────────────────────
  //
  // 問題背景：原本用 session.agent.afterToolCall 偵測連續工具錯誤，
  // 但 pi 的 AgentSession 在每次 prompt() 內部會重新設定 this.agent.afterToolCall，
  // 覆蓋掉此處設定的 guard，導致 guard 從未執行。
  //
  // 修正：改用 session.subscribe() 監聽 tool_execution_end 事件，
  // pi 不會覆蓋外部訂閱者，guard 可正確觸發。
  //
  // 觸發條件：
  // All budgets are scoped to one prompt. Long-lived healthy sessions must not
  // eventually abort merely because their historical turn count is high.
  {
    session.subscribe((event: any) => {
      const run = entry.promptRun;
      if (!run) return;

      if (event.type === 'turn_start' && run.turnCount >= LOOP_POLICY.maxTurnsPerPrompt) {
        if (!run.abortReason) run.abortReason = 'MAX_TURNS';
        agentLog('ERROR', sessionId,
          `loop_guard:abort_before_turn reason=${run.abortReason} completedTurns=${run.turnCount}`);
        session.abort().catch(() => {});
      } else if (event.type === 'turn_end') {
        run.turnCount++;
        agentLog('INFO', sessionId, JSON.stringify({
          event: 'turn_end', turn: run.turnCount, toolCalls: run.toolCallCount,
          elapsedMs: Date.now() - run.startedAt,
        }));
        if (run.turnCount === 1 && run.verificationExpected && run.toolCallCount === 0 && !run.verificationRetryQueued) {
          run.verificationRetryQueued = true;
          agentLog('WARN', sessionId, JSON.stringify({ event: 'verification_retry', reason: 'project_evidence_expected_but_no_tool_call' }));
          session.sendCustomMessage(
            {
              customType: 'platform-verification-reminder',
              content: '[平台查證提醒] 這個問題明確涉及目前專案內容，但首輪尚未取得專案證據。請先判斷是否需要使用可用工具查證；若現有可信內容確實充分，請說明依據後再完成回答。',
              display: false,
            },
            { deliverAs: 'followUp' },
          ).catch((err: any) => agentLog('WARN', sessionId, `verification_retry:queue_failed ${err.message}`));
        }
        if (run.turnCount >= LOOP_POLICY.softTurnReminder &&
            run.turnCount < LOOP_POLICY.maxTurnsPerPrompt &&
            !run.budgetReminderQueued && !run.abortReason) {
          run.budgetReminderQueued = true;
          agentLog('WARN', sessionId, JSON.stringify({
            event: 'loop_budget_reminder', turn: run.turnCount,
            hardLimit: LOOP_POLICY.maxTurnsPerPrompt,
          }));
          // A budget reminder must affect the active tool loop. followUp waits
          // until the loop finishes, so it cannot help the model converge.
          session.sendCustomMessage(
            {
              customType: 'platform-loop-budget-reminder',
              content: '[平台執行預算提醒] 已接近本次工具迴圈上限。請停止擴張搜尋範圍，使用目前證據完成回答；若必要資訊仍不足，請清楚說明已完成內容、剩餘事項與需要確認的決定。',
              display: false,
            },
            { deliverAs: 'steer' },
          ).catch((err: any) => agentLog('WARN', sessionId, `loop_budget_reminder:steer_failed ${err.message}`));
        }
        if (run.turnCount >= LOOP_POLICY.maxTurnsPerPrompt && !run.abortReason) {
          run.abortReason = 'MAX_TURNS';
          agentLog('ERROR', sessionId, `loop_guard:abort reason=${run.abortReason} turns=${run.turnCount}`);
          session.abort().catch(() => {});
        }
      } else if (event.type === 'tool_execution_end') {
        const toolFailed = event.isError === true || event.result?.details?.isError === true;
        if (toolFailed) {
          const rc  = event.result?.content;
          const txt = Array.isArray(rc)
            ? (rc.find((c: any) => c?.type === 'text')?.text ?? '')
            : (typeof event.result === 'string' ? event.result : '');
          const key = `${event.toolName as string}:${txt.slice(0, 80)}`;
          if (key === run.consecutiveErrorKey) {
            run.consecutiveErrorCount++;
            if (run.consecutiveErrorCount >= LOOP_POLICY.maxConsecutiveSameError &&
                !run.abortReason && !run.loopRecoveryReason) {
              run.loopRecoveryReason = 'REPEATED_ERROR';
              run.loopRecoveryBlockedKeys = run.recentCallKeys.length > 0
                ? [run.recentCallKeys.at(-1)!]
                : [];
              run.loopRecoveryViolations = 0;
              agentLog('WARN', sessionId,
                `loop_guard:intervene reason=${run.loopRecoveryReason} tool=${event.toolName} consecutive=${run.consecutiveErrorCount}`);
            }
          } else {
            run.consecutiveErrorKey = key;
            run.consecutiveErrorCount = 1;
          }
        } else {
          run.consecutiveErrorCount = 0;
          run.consecutiveErrorKey = '';
        }
      }
    });
  }

  // session resume 時，從磁碟載入的訊息反推 toolsAndSysOverhead，
  // 供監控與壓縮後 context 估算使用；不修改已建立 Session 的壓縮參數。
  // 詳見 recalcOverheadFromSession。
  if (isResume) {
    recalcOverheadFromSession(entry, session, sessionId, 'compaction:overhead:restored');
  }

  _sessions.set(sessionId, entry);

  agentLog('INFO', sessionId,
    `session:ready model=${agentConfig.provider}/${agentConfig.model} tools=${customTools.map(t => t.name).join(',') || 'default'}`);
  console.log(`[runner:${AGENT_ID}] Session ready: ${sessionId} (user: ${userId})`);
  return entry;
}

export async function getOrRestoreSession(sessionId: string): Promise<SessionEntry | null> {
  const existing = _sessions.get(sessionId);
  if (existing) return existing;

  const sessionFile = path.join(SESSIONS_DIR, sessionId, `${sessionId}.jsonl`);
  const metaFile    = path.join(SESSIONS_DIR, sessionId, `${sessionId}.meta.json`);
  try {
    await fs.access(sessionFile);
    let userId = 'anonymous';
    let meta: { userId?: string; storageUserId?: string; mode?: SessionEntry['mode']; parentSessionId?: string; parentAgentId?: string } = {};
    try {
      meta = JSON.parse(await fs.readFile(metaFile, 'utf-8'));
      userId = meta.userId ?? userId;
    } catch { /* no meta */ }
    agentLog('WARN', sessionId, `session:auto-restore user=${userId}`);
    return createSession(sessionId, userId, {
      mode: meta.mode ?? 'direct',
      parentSessionId: meta.parentSessionId,
      parentAgentId: meta.parentAgentId,
      ...(meta.storageUserId ? { storageBinding: { storageDomainId: STORAGE_DOMAIN_ID, storageUserId: meta.storageUserId } } : {}),
    });
  } catch {
    return null; // JSONL 不存在 → session 已被正常刪除
  }
}
