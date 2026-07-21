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
  estimateTokens,
} from '@earendil-works/pi-coding-agent';
import { cleanupSessionResources } from '@earendil-works/pi-ai';
import type { Model } from '@earendil-works/pi-ai';
import type { AgentSession, ToolDefinition, AuthStorage, ModelRegistry } from '@earendil-works/pi-coding-agent';
import { loadAgentConfig } from './agent-config.js';
import type { AgentConfig } from './agent-config.js';
import { SecureResourceLoader } from './secure-resource-loader.js';
import { OperationalResourceLoader } from './operational-resource-loader.js';
import { buildAuthStorage, buildModelRegistry, loadModel } from './model-loader.js';
import { loadCustomTools } from './tools/loader.js';
import { AGENT_ID, SESSIONS_DIR, WORKSPACE_BASE } from './config.js';
import { agentLog } from './logger.js';

// ── pi-subagents extension path（自動偵測：安裝即生效）─────────────────────────────
const _req = createRequire(import.meta.url);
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
  createdAt: number;
  lastUsedAt: number;
  /** SettingsManager instance，用於動態調整 keepRecentTokens */
  sm?: SettingsManager;
  /** agentConfig snapshot，供 applyOverheadToEntry 計算使用 */
  agentConfig?: { contextWindow?: number; maxTokens?: number };
  /**
   * 估算 tool definitions + system prompt 的 token overhead。
   * 由每次正常 done 事件反推：toolsAndSysOverhead = lastAsst.usage.input - estimateTokens(msgsBeforeAsst)
   * 用於 estimatePostCompactionTokens 取代不精確的 sysPrompt.length/4。
   * 對中文對話尤其重要：chars/4 估算嚴重低估，此值從實際 LLM 用量反推更準確。
   */
  toolsAndSysOverhead?: number;
}

interface SessionDeps {
  agentConfig: AgentConfig;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  model?: any;
  authStorage: AuthStorage;
  modelRegistry: ModelRegistry;
  agentDir: string;
  /** 工廠函式：為每個 session 建立專屬工具組（含 delegate_agent + read_shared_file） */
  makeToolsForSession: (sessionId: string, userId: string) => ToolDefinition[];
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

// ── Helpers ───────────────────────────────────────────────────────────────────

export function userWorkspaceDir(userId: string): string {
  const safe = userId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'anonymous';
  return path.join(WORKSPACE_BASE, safe);
}

/**
 * 更新 entry.toolsAndSysOverhead，並同步重算 compaction keepRecentTokens。
 *
 * 問題背景：session 初始化時 keepRecentTokens 以 sysPrompt.length/4 計算，
 * 但 tool definitions（約 6,000 tokens）不在 systemPrompt 中，導致 overhead
 * 被低估，keepRecentTokens 被高估 → 壓縮後 context 仍接近 threshold → 壓縮效果差。
 *
 * 此函式在每次正常輪次取得真實 usage.input 後呼叫，以實際數字修正設定。
 * isResume 路徑和 done 事件路徑共用此函式，確保邏輯一致。
 *
 * @param entry     SessionEntry（含 session 和 sm 參照）
 * @param overhead  tool_definitions + sysPrompt 的合計 token 數（從 usage.input 反推）
 * @param sm        SettingsManager instance（由 createSession 建立，entry 不直接保存）
 * @param agentConfig 含 contextWindow / maxTokens
 * @param sessionId 僅用於 log
 */
export function applyOverheadToEntry(
  entry: SessionEntry,
  overhead: number,
  sm: SettingsManager,
  agentConfig: { contextWindow?: number; maxTokens?: number },
  sessionId: string,
): void {
  if (overhead <= 0) return;
  const prevOverhead = entry.toolsAndSysOverhead;
  entry.toolsAndSysOverhead = overhead;

  const ctxWindow = agentConfig.contextWindow;
  const maxTokens = agentConfig.maxTokens ?? 8192;
  if (!ctxWindow) return; // 雲端大視窗模型不需調整

  // 與 createSession 保持一致的公式，確保 keepRecentTokens 以正確的 threshold 計算
  const smReserveTokens = ctxWindow <= 32768
    ? Math.max(Math.ceil(maxTokens * 1.85), Math.floor(ctxWindow * 0.30))
    : Math.ceil(maxTokens * 1.2);
  const threshold        = ctxWindow - smReserveTokens;
  const summaryOverhead  = 500;
  const targetFill       = Math.floor(threshold * 0.60);
  const keepRecentTokens = Math.max(2048, targetFill - overhead - summaryOverhead);

  const smAny = sm as any;
  if (!smAny.globalSettings?.compaction) return; // 未設定壓縮，跳過
  smAny.globalSettings.compaction.keepRecentTokens = keepRecentTokens;
  if (smAny.settings?.compaction) smAny.settings.compaction.keepRecentTokens = keepRecentTokens;

  if (prevOverhead !== overhead) {
    agentLog('INFO', sessionId,
      `compaction:keepRecent:updated overhead=${overhead} keepRecent=${keepRecentTokens} targetFill=${targetFill}`);
  }
}

/**
 * 從 session.messages 反推 toolsAndSysOverhead 並套用到 entry。
 *
 * 找壓縮邊界後最後一筆有效 assistant usage.input，計算：
 *   overhead = usage.input - estimateTokens(msgsBeforeAsst)
 * 再呼叫 applyOverheadToEntry 更新 entry 並重算 keepRecentTokens。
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
    if (m.role === 'assistant' && m.usage?.input && m.stopReason !== 'aborted' && m.stopReason !== 'error') {
      const msgsBeforeAsst = msgs.slice(0, i);
      const preMsgEst = msgsBeforeAsst.reduce((acc: number, msg: any) => acc + estimateTokens(msg), 0);
      const overhead = m.usage.input - preMsgEst;
      agentLog('INFO', sessionId, `${logPrefix} ctxInput=${m.usage.input} msgEst=${preMsgEst} overhead=${overhead}`);
      if (entry.sm && entry.agentConfig) {
        applyOverheadToEntry(entry, overhead, entry.sm, entry.agentConfig, sessionId);
      } else if (overhead > 0) {
        entry.toolsAndSysOverhead = overhead;
      }
      break;
    }
  }
}

interface ResolvedAttachment { fileId: string; containerPath: string; originalName: string; mimeType: string }
const _sessionAttachments = new Map<string, ResolvedAttachment[]>();

/** 在每次 /prompt 呼叫開始時儲存本次附件；無附件時清除。*/
export function setSessionAttachments(sessionId: string, attachments: ResolvedAttachment[]): void {
  if (attachments.length > 0) _sessionAttachments.set(sessionId, attachments);
  else _sessionAttachments.delete(sessionId);
}

/** delegate tool 讀取目前 session 的附件 fileId。*/
export function getSessionAttachments(sessionId: string): ResolvedAttachment[] {
  return _sessionAttachments.get(sessionId) ?? [];
}

// ── Core operations ───────────────────────────────────────────────────────────

export async function createSession(sessionId: string, userId: string): Promise<SessionEntry> {
  if (!_deps) throw new Error('[SessionManager] not initialized — call initSessionManager() first');

  try { cleanupSessionResources(sessionId); } catch { /* ignore */ }

  // 每個 session 有獨立子目錄，pi-subagents 的 subagent-artifacts 會落在其中
  // 刪除 session 時 recursive delete {sessionId}/ 即可清除所有相關產物
  const sessionDir   = path.join(SESSIONS_DIR, sessionId);
  const sessionFile  = path.join(sessionDir, `${sessionId}.jsonl`);
  const metaFile     = path.join(sessionDir, `${sessionId}.meta.json`);
  const workspaceDir = userWorkspaceDir(userId);

  await fs.mkdir(sessionDir,    { recursive: true });
  await fs.mkdir(workspaceDir,  { recursive: true });
  await fs.writeFile(metaFile, JSON.stringify({ userId, sessionId }), 'utf-8').catch(() => {});

  // Load the allowlist before composing operational hints. A model must never be
  // instructed to call a tool that this agent does not actually expose.
  const agentConfig = await loadAgentConfig();
  const loader = new SecureResourceLoader(new OperationalResourceLoader(new DefaultResourceLoader({
    cwd: workspaceDir,
    agentDir: _deps.agentDir,
    // 若 pi-subagents 已安裝（/app/node_modules/pi-subagents），自動載入 subagent 工具
    ...(piSubagentsDir ? { additionalExtensionPaths: [piSubagentsDir] } : {}),
  }), agentConfig.tools));
  await loader.reload();

  // 判斷是建立還是續接
  let isResume = false;
  try {
    await fs.access(sessionFile);
    isResume = true;
  } catch {
    await fs.writeFile(sessionFile, '', 'utf-8');
  }
  agentLog('INFO', sessionId, isResume ? `session:resume user=${userId}` : `session:create user=${userId}`);

  const sessionManager = JsonlSessionManager.open(sessionFile);

  // 每次新 session 從磁碟重新讀取 agent.json 與 tools/
  // 修改 agent.json（model / maxTokens / provider）或新增/修改自訂工具後，
  // 開新對話即可生效，不需重建或重啟容器。
  // AGENTS.md / skills / prompts 本來就由 DefaultResourceLoader 每次重載，毋須額外處理。
  const authStorage   = buildAuthStorage(agentConfig);
  const modelRegistry = buildModelRegistry(authStorage);
  const model         = loadModel(agentConfig, modelRegistry);
  const freshTools    = await loadCustomTools();
  const customTools   = [..._deps.makeToolsForSession(sessionId, userId), ...freshTools];

  // ── SettingsManager ───────────────────────────────────────────────────────
  // 官方設計（docs/compaction.md）：
  //   reserveTokens  = LLM 輸出空間（系統提示已含在 usage.input，無需重複預留）
  //   keepRecentTokens = 從最新訊息往回累加到此 token 數為止（保留不壓縮的部分）
  //   threshold = contextWindow - reserveTokens
  //   壓縮後 context = systemPrompt + summary + keptRecent
  //                  必須 < threshold，否則下一輪立刻再觸發壓縮
  //
  // 地端模型先以保守預設初始化，session 建立後讀取真實 systemPrompt 大小動態調整。
  // 雲端模型（無 contextWindow）使用 library default（reserveTokens=16384, keepRecentTokens=20000）。
  const ctxWindowForSm = agentConfig.contextWindow;
  const smMaxTokens    = agentConfig.maxTokens ?? 8192;
  // reserveTokens：留足 LLM 輸出空間 + 多輪 tool-call 緩衝。
  //
  // 問題一：pi 壓縮只在 session.prompt() 開頭觸發。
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
    ? (ctxWindowForSm <= 32768
        ? Math.max(Math.ceil(smMaxTokens * 1.85), Math.floor(ctxWindowForSm * 0.30))
        : Math.ceil(smMaxTokens * 1.2))
    : undefined;
  const sm = SettingsManager.inMemory(
    ctxWindowForSm && smReserveTokens
      ? { compaction: { reserveTokens: smReserveTokens, keepRecentTokens: 4096 } } // keepRecentTokens 暫設保守值，session 建立後更新
      : {}
  );
  sm.setTransport('sse');
  if (agentConfig.thinkingLevel)
    sm.setDefaultThinkingLevel(agentConfig.thinkingLevel as any);

  const { session } = await createAgentSession({
    cwd:             workspaceDir,
    agentDir:        _deps.agentDir,
    resourceLoader:  loader,
    sessionManager,
    authStorage,
    modelRegistry,
    settingsManager: sm,
    ...(model                      ? { model }                            : {}),
    ...(agentConfig.tools?.length  ? { tools: agentConfig.tools }         : {}),
    ...(agentConfig.excludeTools   ? { excludeTools: agentConfig.excludeTools } : {}),
    ...(agentConfig.noTools        ? { noTools: agentConfig.noTools }     : {}),
    ...(customTools.length         ? { customTools }                      : {}),
  });

  // 地端模型：session 建立後系統提示已載入，依實際大小動態調整 keepRecentTokens。
  //
  // 問題：系統提示（AGENTS.md + 工具定義）可能佔 contextWindow 的 30-40%。
  // 若 keepRecentTokens 不考慮系統提示大小 → 壓縮後 context 仍接近 threshold
  // → 下一輪立刻再觸發壓縮。
  //
  // 目標：壓縮後 context（sysPrompt + summary + keptRecent）≤ threshold × 60%
  // 剩餘 40% headroom 確保至少可多輪對話才觸發下次壓縮。
  if (ctxWindowForSm && smReserveTokens) {
    const threshold        = ctxWindowForSm - smReserveTokens;
    const sysPromptTokens  = Math.ceil(((session as any).systemPrompt?.length ?? 0) / 4);
    const summaryOverhead  = 500; // compaction summary 估算 ~500 tokens
    const targetFill       = Math.floor(threshold * 0.60);
    const keepRecentTokens = Math.max(2048, targetFill - sysPromptTokens - summaryOverhead);

    // SettingsManager 無 public setter for reserveTokens/keepRecentTokens。
    // 直接更新 in-memory 物件（globalSettings = source，settings = merged cache）。
    // 安全：InMemorySettingsStorage 不寫檔，不影響磁碟狀態。
    const smAny = sm as any;
    if (!smAny.globalSettings.compaction) smAny.globalSettings.compaction = {};
    smAny.globalSettings.compaction.reserveTokens    = smReserveTokens;
    smAny.globalSettings.compaction.keepRecentTokens = keepRecentTokens;
    if (!smAny.settings.compaction) smAny.settings.compaction = {};
    smAny.settings.compaction.reserveTokens          = smReserveTokens;
    smAny.settings.compaction.keepRecentTokens       = keepRecentTokens;

    agentLog('INFO', sessionId,
      `compaction:tuned ctxWindow=${ctxWindowForSm} sysPrompt=${sysPromptTokens}tok ` +
      `threshold=${threshold} keepRecent=${keepRecentTokens} targetFill=${targetFill}`);
  }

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
  //   1. 連續 LOOP_THRESHOLD 次相同工具 + 相同錯誤訊息 → abort session
  //   2. 累計 MAX_AGENT_TURNS 輪次（跨 prompt）→ abort session（防無限委派）
  {
    const LOOP_THRESHOLD  = 5;   // 連續相同工具錯誤 5 次 → abort
    const MAX_AGENT_TURNS = 120; // 單 session 累計 turns 上限（防異常長跑）
    let _errCount    = 0;
    let _lastErrKey  = '';
    let _totalTurns  = 0;
    let _promptTurns = 0; // 本次 prompt 內的 turns，agent_end 時累加到 _totalTurns

    session.subscribe((event: any) => {
      if (event.type === 'agent_start') {
        _promptTurns = 0;
      } else if (event.type === 'turn_end') {
        _promptTurns++;
      } else if (event.type === 'tool_execution_end') {
        if (event.isError) {
          const rc  = event.result?.content;
          const txt = Array.isArray(rc)
            ? (rc.find((c: any) => c?.type === 'text')?.text ?? '')
            : (typeof event.result === 'string' ? event.result : '');
          const key = `${event.toolName as string}:${txt.slice(0, 80)}`;
          if (key === _lastErrKey) {
            _errCount++;
            if (_errCount >= LOOP_THRESHOLD) {
              agentLog('ERROR', sessionId,
                `loop_guard:abort tool=${event.toolName} consecutive=${_errCount} — aborting session`);
              _errCount = 0;
              session.abort().catch(() => {});
            }
          } else {
            _lastErrKey = key;
            _errCount   = 1;
          }
        } else {
          // 成功工具呼叫重置計數
          _errCount   = 0;
          _lastErrKey = '';

          // ── L3: tool_result_budget ─────────────────────────────────────────
          // 單一 tool result 超出 context budget 上限時立即截斷，防止大檔案（如數百KB
          // 的 Config.json）一次性注入導致 context 溢出、壓縮也救不了的連鎖崩潰。
          // ── L2: micro_compact ──────────────────────────────────────────────
          // 保留最近 L2_KEEP_RECENT 筆完整 tool result，舊的替換為佔位符，
          // 減少 context 累積速度，讓壓縮有更多 headroom 可用。
          //
          // 設計原則（同 s08 context_compact）：便宜操作先跑（0 API 呼叫），
          // 貴的 LLM 摘要壓縮作為最後一道防線。
          {
            const msgs: any[] = (session as any).messages ?? [];
            const ctxWin = ctxWindowForSm ?? 0;
            // L3 上限：context window 的 25% × 3 char/token（對中文保守估算）
            // 例如 ctxWindow=70399 → L3_MAX = 70399 × 3 × 0.25 ≈ 52,800 chars
            // 預設 16,000 chars（雲端大視窗模型也受保護，避免 A2A 傳回大量內容）
            const L3_MAX_CHARS = ctxWin > 0 ? Math.floor(ctxWin * 3 * 0.25) : 16_000;
            const L2_KEEP_RECENT = 3; // 保留最近 3 筆 tool result 完整內容

            // 收集所有有意義大小的 tool result 訊息索引
            const toolResultIdxs: number[] = [];
            for (let i = 0; i < msgs.length; i++) {
              const msg = msgs[i];
              if (!msg) continue;
              // Format A: pi / Anthropic 格式 { role:'user', content:[{type:'tool_result',...}] }
              if (msg.role === 'user' && Array.isArray(msg.content)) {
                if (msg.content.some((b: any) => b?.type === 'tool_result' && typeof b.content === 'string' && b.content.length > 200))
                  toolResultIdxs.push(i);
              }
              // Format B: OpenAI 格式 { role:'tool', content: string }
              else if (msg.role === 'tool' && typeof msg.content === 'string' && msg.content.length > 200) {
                toolResultIdxs.push(i);
              }
            }

            // L3: 截斷最近一筆超大 tool result
            if (toolResultIdxs.length > 0) {
              const lastIdx = toolResultIdxs[toolResultIdxs.length - 1];
              const msg = msgs[lastIdx];
              if (msg.role === 'user' && Array.isArray(msg.content)) {
                for (const block of msg.content) {
                  if (block?.type === 'tool_result' && typeof block.content === 'string' && block.content.length > L3_MAX_CHARS) {
                    const total = block.content.length;
                    block.content = block.content.slice(0, L3_MAX_CHARS) +
                      `\n\n[L3:truncated] 內容截斷（共 ${total} chars，上限 ${L3_MAX_CHARS} chars）。` +
                      `請用 bash/Python 只讀取所需片段，避免讀整個大檔案。`;
                    agentLog('WARN', sessionId,
                      `l3:budget tool=${event.toolName as string} total=${total} limit=${L3_MAX_CHARS} truncated`);
                  }
                }
              } else if (msg.role === 'tool' && typeof msg.content === 'string' && msg.content.length > L3_MAX_CHARS) {
                const total = msg.content.length;
                msgs[lastIdx] = {
                  ...msg,
                  content: msg.content.slice(0, L3_MAX_CHARS) +
                    `\n\n[L3:truncated] 內容截斷（共 ${total} chars，上限 ${L3_MAX_CHARS} chars）。` +
                    `請用 bash/Python 只讀取所需片段，避免讀整個大檔案。`,
                };
                agentLog('WARN', sessionId,
                  `l3:budget tool=${event.toolName as string} total=${total} limit=${L3_MAX_CHARS} truncated`);
              }
            }

            // L2: 壓縮舊 tool result（保留最近 L2_KEEP_RECENT 筆完整）
            if (toolResultIdxs.length > L2_KEEP_RECENT) {
              const toCompact = toolResultIdxs.slice(0, toolResultIdxs.length - L2_KEEP_RECENT);
              let compacted = 0;
              for (const idx of toCompact) {
                const msg = msgs[idx];
                if (msg.role === 'user' && Array.isArray(msg.content)) {
                  let changed = false;
                  const newContent = msg.content.map((b: any) => {
                    if (b?.type === 'tool_result' && typeof b.content === 'string' && b.content.length > 200) {
                      changed = true; compacted++;
                      return { ...b, content: '[L2:compacted] 舊 tool result 已清除以節省 context 空間，需要時請重新呼叫工具。' };
                    }
                    return b;
                  });
                  if (changed) msgs[idx] = { ...msg, content: newContent };
                } else if (msg.role === 'tool' && typeof msg.content === 'string' && msg.content.length > 200) {
                  msgs[idx] = { ...msg, content: '[L2:compacted] 舊 tool result 已清除以節省 context 空間，需要時請重新呼叫工具。' };
                  compacted++;
                }
              }
              if (compacted > 0)
                agentLog('INFO', sessionId,
                  `l2:micro_compact compacted=${compacted} total=${toolResultIdxs.length} keepRecent=${L2_KEEP_RECENT}`);
            }
          }
        }
      } else if (event.type === 'agent_end') {
        // 每次 agent_end（一次 prompt 完成）重置錯誤連續計數，累加總 turns
        // 注意：pi 的 agent_end 事件沒有 turns 欄位，必須由 turn_end 事件自行計數。
        _errCount   = 0;
        _lastErrKey = '';
        _totalTurns += _promptTurns;
        _promptTurns = 0;
        if (_totalTurns >= MAX_AGENT_TURNS) {
          agentLog('ERROR', sessionId,
            `loop_guard:max_turns totalTurns=${_totalTurns} >= ${MAX_AGENT_TURNS} — aborting session`);
          session.abort().catch(() => {});
        }
      }
    });
  }

  const entry: SessionEntry = {
    session,
    userId,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    sm,
    agentConfig: { contextWindow: agentConfig.contextWindow, maxTokens: agentConfig.maxTokens },
  };

  // session resume 時，從磁碟載入的訊息反推 toolsAndSysOverhead，
  // 並同步重算 keepRecentTokens，讓壓縮設定準確反映真實 overhead。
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
    try { userId = JSON.parse(await fs.readFile(metaFile, 'utf-8')).userId ?? userId; } catch { /* no meta */ }
    agentLog('WARN', sessionId, `session:auto-restore user=${userId}`);
    return createSession(sessionId, userId);
  } catch {
    return null; // JSONL 不存在 → session 已被正常刪除
  }
}
