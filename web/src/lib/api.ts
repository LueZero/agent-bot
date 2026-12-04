// ── API base ─────────────────────────────────────────────
import { STORAGE_KEYS, getStorage } from './storage'
import { openMessageStream } from './message-stream'

const getOrchestrationBase = () => {
  // /api/orchestration proxy → orchestrator (port 9000)
  return '/api/orchestration'
}

const getHeaders = (): HeadersInit => {
  // 優先使用 memberToken（per-user JWT，提供正確的 userId 隔離）
  // fallback 到 apiKey（開發 / 無登入時）
  const token = getStorage(STORAGE_KEYS.memberToken) || getStorage(STORAGE_KEYS.apiKey, 'dev-key')
  return token ? { Authorization: `Bearer ${token}` } : {}
}
async function orchReq<T>(path: string, init?: RequestInit): Promise<T> {
  const url = `${getOrchestrationBase()}${path}`
  const hasBody = init?.body !== undefined && init?.body !== null
  const baseHeaders = hasBody
    ? { ...getHeaders(), 'Content-Type': 'application/json' }
    : getHeaders()
  const res = await fetch(url, { ...init, headers: { ...baseHeaders, ...(init?.headers || {}) } })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }))
    throw new Error((err as { error?: string }).error || res.statusText)
  }
  return res.json()
}
const orchGet = <T>(path: string) => orchReq<T>(path)
const orchPost = <T>(path: string, body?: unknown) =>
  orchReq<T>(path, { method: 'POST', body: JSON.stringify(body ?? {}) })
const orchPut = <T>(path: string, body?: unknown) =>
  orchReq<T>(path, { method: 'PUT', body: body !== undefined ? JSON.stringify(body) : undefined })
const orchDel = <T>(path: string) => orchReq<T>(path, { method: 'DELETE' })

function buildQuery(params?: Record<string, unknown>): string {
  if (!params) return ''
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== null)
  if (entries.length === 0) return ''
  return '?' + entries.map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&')
}

// ── Types ─────────────────────────────────────────────────
export interface DashboardMetrics {
  uptime: number
  memoryUsage: { total: number; used: number; free: number }
  diskUsage: { total: number; used: number; free: number; path: string }
  containers: { running: number; total: number }
  containerDetails?: { running: number; idle: number; stopped: number }
  cpu?: number
  todayContainerRuns?: number
  activeSessions?: number
  todayMessages?: number
  todayTokens?: number
  todayOutputTokens?: number
  todayScheduledRuns?: number
  todayScheduledTotal?: number
}

export interface RegisteredGroup {
  name: string
  folder: string
  trigger: string
  description?: string
  platform?: string
  jid?: string
  lastActivity?: string
  mediaUsage?: { totalSize: number; fileCount: number }
  todayConversations?: number
  todayTokens?: number
  todayOutputTokens?: number
  todayMessages?: number
  currentModel?: string
  isRunning?: boolean
  /** If set, this group runs on a remote Worker machine via MQ */
  workerConfig?: { workerId: string }
}

export interface GroupStats {
  todayConversations: number
  todayTokens: number
  todayOutputTokens: number
  todayMessages: number
  todayScheduledRuns: number
  currentModel?: string
  isRunning: boolean
}

export interface ScheduledTask {
  id: string
  group_folder: string
  chat_jid: string
  prompt: string
  schedule_type: string
  schedule_value: string
  next_run?: string
  last_run?: string
  last_result?: string
  status: string
  created_at?: string
  context_mode?: string
}

export interface ChatInfo {
  jid: string
  name: string
  unreadCount: number
  lastMessage?: string
}

export interface BoardEntry {
  id?: string
  runId: string
  group: string
  status: string
  prompt?: string
  result?: string
  startedAt?: string
  finishedAt?: string
  model?: string
  source?: string
  timestamp?: string
}

export interface ConversationListItem {
  filename: string
  timestamp?: string
  createdAt?: string
  preview?: string
  content?: string
}

export interface ConversationFileItem {
  filename: string
  timestamp?: string
  content: string
}

export interface GroupConfig {
  containerConfig?: Record<string, unknown>
  [key: string]: unknown
}

export interface ModelProvider {
  provider: string
  displayName: string
  models: string[]
}

export interface SkillInfo { name: string; description?: string; selected?: boolean; type?: 'local' | 'global' }
export interface McpInfo { name: string; description?: string; selected?: boolean; type?: 'local' | 'global' }
export interface UnregisteredGroup {
  jid: string
  name: string
  lastActivity: string | null
  platform?: 'whatsapp' | 'telegram' | 'web'
}

export interface SessionListItem {
  id: string
  createdAt: string
  lastActiveAt?: string
  firstPrompt?: string
  summary?: string
  isCurrent: boolean
  agentId?: string
  readOnly?: boolean
  mode?: 'direct' | 'delegated' | 'legacy'
  parentSessionId?: string
  parentAgentId?: string
  displayParentSessionId?: string
  displayParentAgentId?: string
  turnCount?: number
  tokenUsage?: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    totalCostUsd: number
  }
}

export interface SessionContextStats {
  sessionId: string
  userMessages: number
  assistantMessages: number
  totalMessages: number
  /** Input tokens of latest assistant turn ─X the current context window fill. null before first AI reply. */
  latestInputTokens: number | null
  /** Output tokens of latest assistant turn ─X the last AI response size. */
  latestOutputTokens: number | null
  /** Fallback estimate from char counts when opencode.db unavailable. */
  estimatedTotalTokens: number
  contextWindowSize: number
  pctTotal: number
  lastActiveAt?: string
}

export interface UserSessionGroup {
  userId: string
  sessions: SessionListItem[]
}

// ── Pi Orchestrator Types ─────────────────────────────────
export interface AgentInfo {
  id: string
  name: string
  description?: string
  endpoint?: string
  status?: 'online' | 'offline' | 'unknown'
  /** 模型 Context Window 大小（tokens），用於前台 token 用量進度條 */
  contextWindow?: number
}

// ── Pi Tasks（排程任務）型別 ──────────────────────────────
export type PiScheduleType = 'cron' | 'once' | 'manual'
export type PiTaskStatus = 'active' | 'pending' | 'paused' | 'done' | 'cancelled'
export type PiTaskRunStatus = 'queued' | 'running' | 'done' | 'failed' | 'timeout' | 'aborted'

export interface PiTask {
  id: string
  ownerUserKey: string
  agentId: string
  agentFolder: string
  prompt: string
  scheduleType: PiScheduleType
  scheduleCron?: string
  runAt?: string
  status: PiTaskStatus
  maxRetry: number
  timeoutSec: number
  tags: string[]
  createdAt: string
  updatedAt: string
}

export interface PiTaskRun {
  id: string
  taskId: string
  sessionId?: string
  status: PiTaskRunStatus
  retryCount: number
  result?: string
  error?: string
  inputTokens?: number
  outputTokens?: number
  triggeredAt: string
  startedAt?: string
  finishedAt?: string
}

export interface PiTaskCreateDto {
  agentId: string
  agentFolder?: string  // 選填；空白時後端自動以 agentId 代入
  prompt: string
  scheduleType: PiScheduleType
  scheduleCron?: string
  runAt?: string
  maxRetry?: number
  timeoutSec?: number
  tags?: string[]
}

export interface HistoryContentBlock {
  id?: string
  type: string
  contentIndex: number
  text?: string
  thinking?: string
  thinkingSignature?: string
  toolCallId?: string
  toolName?: string
  arguments?: unknown
  [key: string]: unknown
}

export interface ChatMessage {
  id: string
  sequence?: number
  role: 'user' | 'assistant' | 'toolResult'
  content: string
  blocks?: HistoryContentBlock[]
  timestamp: string
  sessionId?: string
  toolCallId?: string
  toolName?: string
  isError?: boolean
  presentation?: 'commentary' | 'final' | 'execution'
}

export interface ActiveContextActivity {
  messageCount: number
  assistantCount: number
  toolCallCount: number
  toolResultCount: number
  toolErrorCount: number
}

export interface LastPromptActivity {
  turns: number
  toolCalls: number
  toolResults: number
  toolErrors: number
  maxTurns: number
  maxToolCalls: number
}

export interface SessionStatsResponse {
  sessionId: string
  contextUsage: {
    tokens: number | null
    contextWindow: number
    percent: number | null
  } | null
  contextBudget: {
    reservedTokens: number
    usableTokens: number
  } | null
  activeContextActivity: ActiveContextActivity | null
  lastPromptActivity: LastPromptActivity | null
}

export interface UploadedFileMeta {
  fileId: string
  fileRef?: { storageDomainId: string; relativePath: string }
  relativePath?: string
  originalName: string
  mimeType: string
  sizeBytes: number
  uploadedBy: string
  uploadedAt: number
  isShared: boolean
}

export interface WorkspaceFile {
  fileId?: string
  name: string
  relativePath: string
  size: number
  modifiedAt: number
}

// SessionRecord 用 sessionId(非 id)、createdAt 為 number
// 此 helper 統一轉為 SessionListItem，避免 undefined.slice() 崩潰白頁
function normalizeSession(raw: Record<string, unknown>): SessionListItem {
  const id = (raw.id ?? raw.sessionId ?? '') as string
  const rawCat = raw.createdAt
  const createdAt = typeof rawCat === 'number'
    ? new Date(rawCat).toISOString()
    : (rawCat as string | undefined) ?? new Date().toISOString()
  const rawLat = raw.lastActiveAt ?? raw.lastActivityAt
  const lastActiveAt = typeof rawLat === 'number'
    ? new Date(rawLat as number).toISOString()
    : rawLat as string | undefined
  return {
    id,
    createdAt,
    lastActiveAt,
    firstPrompt: raw.firstPrompt as string | undefined,
    summary: raw.summary as string | undefined,
    isCurrent: (raw.isCurrent as boolean | undefined) ?? false,
    agentId: raw.agentId as string | undefined,
    readOnly: raw.readOnly as boolean | undefined,
    mode: raw.mode as SessionListItem['mode'],
    parentSessionId: raw.parentSessionId as string | undefined,
    parentAgentId: raw.parentAgentId as string | undefined,
    displayParentSessionId: raw.displayParentSessionId as string | undefined,
    displayParentAgentId: raw.displayParentAgentId as string | undefined,
    turnCount: raw.turnCount as number | undefined,
    tokenUsage: raw.tokenUsage as SessionListItem['tokenUsage'] | undefined,
  }
}

export interface ClientExecutionBudgets {
  controlTimeoutMs: number
  abortTimeoutMs: number
}

export function parseExecutionBudgets(value: unknown): ClientExecutionBudgets {
  if (!value || typeof value !== 'object' || !('controlTimeoutMs' in value) || !('abortTimeoutMs' in value)
    || typeof value.controlTimeoutMs !== 'number' || typeof value.abortTimeoutMs !== 'number'
    || !Number.isSafeInteger(value.controlTimeoutMs) || !Number.isSafeInteger(value.abortTimeoutMs)
    || value.controlTimeoutMs <= 0 || value.abortTimeoutMs <= 0) throw new Error('Invalid execution control policy')
  return { controlTimeoutMs: value.controlTimeoutMs, abortTimeoutMs: value.abortTimeoutMs }
}

export function watchExecutionStream(controller: AbortController, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout>
  const reset = () => {
    clearTimeout(timer)
    timer = setTimeout(() => controller.abort(new DOMException('Stream connection timed out', 'TimeoutError')), timeoutMs)
  }
  reset()
  return { reset, dispose: () => clearTimeout(timer) }
}

// ── API Methods ───────────────────────────────────────────
export const api = {
  piRuntimePolicy: async (signal?: AbortSignal): Promise<{ revision: string; client: ClientExecutionBudgets }> => {
    const timeout = AbortSignal.timeout(5000)
    const value = await orchReq<{ revision: string; client: unknown }>('/api/runtime-policy', {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    return { revision: value.revision, client: parseExecutionBudgets(value.client) }
  },
  // Pi Orchestrator ─X agents / sessions / messages
  agents: () => orchGet<AgentInfo[]>('/api/agents'),
  piAgentPrompts: (agentId: string) =>
    orchGet<{ source: 'prompt'; name: string; description?: string; argumentHint?: string }[]>(`/api/agents/${encodeURIComponent(agentId)}/prompts`).catch(() => []),
  piAgentSkills: (agentId: string) =>
    orchGet<{ source: 'skill'; name: string; description?: string; argumentHint?: string }[]>(`/api/agents/${encodeURIComponent(agentId)}/skills`).catch(() => []),
  piSessions: (agentId?: string) =>
    orchGet<Record<string, unknown>[]>(`/api/sessions${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`)
      .then(list => list.map(normalizeSession)),
  piSessionCreate: (agentId: string) =>
    orchPost<Record<string, unknown>>('/api/sessions', { agentId })
      .then(raw => ({
        id: (raw.id ?? raw.sessionId ?? '') as string,
        createdAt: typeof raw.createdAt === 'number'
          ? new Date(raw.createdAt as number).toISOString()
          : raw.createdAt as string,
      })),
  piSessionDelete: (id: string) =>
    orchDel<{ ok: boolean; status?: 'deleting'; code?: string }>(`/api/sessions/${encodeURIComponent(id)}`),
  piRunState: async (sessionId: string, runId: string, agentId?: string, timeoutMs?: number): Promise<{ status: string; errorCode?: string }> => {
    const budget = timeoutMs ?? (await api.piRuntimePolicy()).client.controlTimeoutMs
    return orchReq<{ status: string; errorCode?: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}${buildQuery({ agentId })}`,
      { signal: AbortSignal.timeout(budget) },
    )
  },
  /** 取得 session context token 用量（切換 session 時初始化進度條用） */
  piSessionStats: (sessionId: string, agentId?: string) => {
    const qs = agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''
    return orchGet<SessionStatsResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/stats${qs}`
    ).catch(() => ({
      sessionId,
      contextUsage: null,
      contextBudget: null,
      activeContextActivity: null,
      lastPromptActivity: null,
    }))
  },
  piMessages: (sessionId: string, agentId?: string) => {
    const qs = agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''
    return orchGet<ChatMessage[]>(`/api/sessions/${encodeURIComponent(sessionId)}/messages${qs}`)
      .catch(() => [] as ChatMessage[])
  },
  piSendMessage: (sessionId: string, content: string) =>
    orchPost<{ success: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, { content }),

  /** 手動觸發 context 壓縮，回傳 SSE Response（呼叫方自行讀取串流） */
  piCompact: (sessionId: string, runId: string, agentId?: string, customInstructions?: string, signal?: AbortSignal): Promise<Response> => {
    const token = getStorage(STORAGE_KEYS.memberToken) || getStorage(STORAGE_KEYS.apiKey, 'dev-key')
    return openMessageStream(`${getOrchestrationBase()}/api/messages/compact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ sessionId, runId, agentId, customInstructions }),
      signal,
    })
  },

  // Compatibility Session file routes; all files use the authenticated user share.
  piWorkspaceFiles: (sessionId: string, agentId?: string) =>
    orchGet<WorkspaceFile[]>(`/api/sessions/${encodeURIComponent(sessionId)}/workspace${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`)
      .catch(() => [] as WorkspaceFile[]),
  piWorkspaceDownloadUrl: (_sessionId: string, relativePath: string, _agentId?: string) =>
    `${getOrchestrationBase()}/api/files/path/${relativePath.split('/').map(encodeURIComponent).join('/')}`,

  // Pi File Service
  piFileUpload: async (file: File, isShared = false): Promise<UploadedFileMeta> => {
    const token = getStorage(STORAGE_KEYS.memberToken) || getStorage(STORAGE_KEYS.apiKey, 'dev-key')
    const form = new FormData()
    form.append('file', file, file.name)
    if (isShared) form.append('isShared', 'true')
    const res = await fetch(`${getOrchestrationBase()}/api/files/upload`, {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: form,
    })
    if (!res.ok) { const e = await res.json().catch(() => ({ error: res.statusText })); throw new Error((e as any).error || res.statusText) }
    return res.json()
  },
  /** 相容 Session 路由，檔案由入口 Orchestrator 的使用者共用目錄提供。 */
  piSessionFileUpload: async (sessionId: string, file: File, agentId?: string): Promise<UploadedFileMeta> => {
    const token = getStorage(STORAGE_KEYS.memberToken) || getStorage(STORAGE_KEYS.apiKey, 'dev-key')
    const form = new FormData()
    form.append('file', file, file.name)
    const res = await fetch(`${getOrchestrationBase()}/api/sessions/${encodeURIComponent(sessionId)}/files${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`, {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: form,
    })
    if (!res.ok) { const e = await res.json().catch(() => ({ error: res.statusText })); throw new Error((e as any).error || res.statusText) }
    return res.json()
  },
  piFiles: () => orchGet<UploadedFileMeta[]>('/api/files'),
  /** 取得目前使用者共用目錄中的檔案 */
  piSessionFiles: (sessionId: string, agentId?: string) =>
    orchGet<UploadedFileMeta[]>(`/api/sessions/${encodeURIComponent(sessionId)}/files${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`)
      .catch(() => [] as UploadedFileMeta[]),
  piFileDelete: (id: string) => orchDel<{ ok: boolean }>(`/api/files/${encodeURIComponent(id)}`),
  piFileDownloadUrl: (id: string) => `${getOrchestrationBase()}/api/files/${encodeURIComponent(id)}`,
  piUserPathDelete: (relativePath: string, recursive = false) =>
    orchDel<{ ok: boolean }>(`/api/files/path/${relativePath.split('/').map(encodeURIComponent).join('/')}?recursive=${recursive}`),
  piFileRename: (id: string, relativePath: string) =>
    orchReq<UploadedFileMeta>(`/api/files/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ relativePath }) }),
  /** 相容 Session 路由，檔案由入口 Orchestrator 的使用者共用目錄提供。 */
  piSessionFileDownloadUrl: (sessionId: string, fileId: string, agentId?: string) =>
    `${getOrchestrationBase()}/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(fileId)}${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`,
  /** 相容 Session 路由，檔案由入口 Orchestrator 的使用者共用目錄提供。 */
  piSessionFileDelete: (sessionId: string, fileId: string, agentId?: string) =>
    orchDel<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(fileId)}${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`),
  /** 刪除目前使用者共用目錄內的檔案或明確選定的子目錄 */
  piWorkspaceFileDelete: (_sessionId: string, relativePath: string, _agentId?: string) =>
    orchDel<{ ok: boolean }>(`/api/files/path/${relativePath.split('/').map(encodeURIComponent).join('/')}?recursive=true`),

  health: () => orchGet<{ ok: boolean; uptime?: number }>('/api/health'),

  // compatible endpoints
  dashboard: () => orchGet<DashboardMetrics>('/api/dashboard'),
  logs: (lines = 200) => orchGet<{ logs: string[] }>(`/api/logs?lines=${lines}`),
  serviceToggle: (enable: boolean) => orchPost('/api/service/toggle', { enable }),
  serviceRestart: () => orchPost('/api/service/restart'),

  groups: (includeStats = false) =>
    orchGet<RegisteredGroup[]>(`/api/groups${includeStats ? '?includeStats=true' : ''}`),
  group: (folder: string) => orchGet<RegisteredGroup & { tasks: ScheduledTask[] }>(`/api/groups/${folder}`),
  groupStats: (folder: string) => orchGet<GroupStats>(`/api/groups/${folder}/stats`),
  groupConfig: (folder: string) => orchGet<GroupConfig>(`/api/groups/${folder}/config`),
  groupConfigSave: (folder: string, data: unknown) => orchPut(`/api/groups/${folder}/config`, data),
  groupLogs: (folder: string, lines = 200) => orchGet<{ logs: string[] }>(`/api/groups/${folder}/logs?lines=${lines}`),
  groupRestart: (folder: string) => orchPost(`/api/groups/${folder}/restart`),
  groupSessionDelete: (folder: string) => orchPost(`/api/groups/${folder}/session/delete`),
  groupDelete: (folder: string) => orchDel(`/api/groups/${folder}`),
  groupConversation: (folder: string, userId?: string, sessionId?: string, agentName?: string) =>
    orchGet<{ content: string; filename: string }>(`/api/groups/${folder}/conversation${userId || sessionId || agentName
      ? `?${new URLSearchParams({
        ...(userId ? { userId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(agentName ? { agentName } : {}),
      }).toString()}`
      : ''
      }`),
  groupConversationByFilename: (folder: string, filename: string) =>
    orchGet<ConversationFileItem>(`/api/groups/${folder}/conversations/${encodeURIComponent(filename)}`),
  groupConversations: (folder: string) =>
    orchGet<ConversationListItem[]>(`/api/groups/${folder}/conversations`),
  groupSkills: (folder: string) => orchGet<SkillInfo[]>(`/api/groups/${folder}/skills`),
  groupMcps: (folder: string) => orchGet<McpInfo[]>(`/api/groups/${folder}/mcps`),
  skills: () => orchGet<SkillInfo[]>('/api/skills'),
  mcps: () => orchGet<McpInfo[]>('/api/mcps'),
  groupsUnregistered: () => orchGet<UnregisteredGroup[]>('/api/groups/unregistered'),
  groupSendMessage: (folder: string, text: string, userId?: string, sessionId?: string, correlationId?: string) =>
    orchPost(`/api/groups/${folder}/message`, { text, userId, ...(sessionId ? { sessionId } : {}), ...(correlationId ? { correlationId } : {}) }),
  /**
   * Send message with optional file attachments via multipart/form-data.
   * Up to `files.length` files are sent; backend writes one IPC payload per file.
   * The first IPC carries `text` (so the agent sees text + first file together);
   * subsequent files are sent as separate payloads with no text.
   */
  groupSendMessageWithFiles: async (
    folder: string,
    text: string,
    files: File[],
    userId?: string,
    sessionId?: string,
    correlationId?: string,
  ) => {
    const url = `${getOrchestrationBase()}/api/groups/${folder}/message`
    const headers = getHeaders() // no Content-Type ─X browser sets multipart boundary
    for (let i = 0; i < files.length; i++) {
      const fd = new FormData()
      // Only the first payload carries the text; the rest are file-only.
      if (i === 0 && text) fd.append('text', text)
      if (userId) fd.append('userId', userId)
      if (sessionId) fd.append('sessionId', sessionId)
      if (i === 0 && correlationId) fd.append('correlationId', correlationId)
      fd.append('file', files[i], files[i].name)
      const res = await fetch(url, { method: 'POST', headers, body: fd })
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }))
        throw new Error((err as { error?: string }).error || res.statusText)
      }
    }
    return { success: true }
  },
  groupModel: (folder: string, model: string) =>
    orchPost(`/api/groups/${folder}/model`, { model }),
  groupAgentsMd: (folder: string) =>
    orchGet<{ content: string }>(`/api/groups/${folder}/agents-md`),
  groupAgentsMdSave: (folder: string, content: string) =>
    orchPut<{ success: boolean }>(`/api/groups/${folder}/agents-md`, { content }),
  globalAgentsMd: () =>
    orchGet<{ content: string }>('/api/global/agents-md'),
  globalAgentsMdSave: (content: string) =>
    orchPut<{ success: boolean }>('/api/global/agents-md', { content }),
  // Session management (per web user)
  sessionList: (folder: string, userId: string, agentName = 'default') =>
    orchGet<SessionListItem[]>(`/api/groups/${folder}/sessions?userId=${encodeURIComponent(userId)}&agentName=${encodeURIComponent(agentName)}`),
  /** Structured chat history for one (folder, sessionId, userId, agentName).
   *  Returned rows carry real DB ids ─X preferred over groupConversation() which
   *  emits markdown that the FE has to parse. */
  sessionMessages: (folder: string, sessionId: string, userId: string, agentName = 'default') =>
    orchGet<Array<{
      id: string
      role: 'user' | 'assistant'
      content: string
      senderName?: string
      timestamp: string
      sessionId: string
      attachments?: Array<{
        mediaId: string
        mediaType: 'image' | 'video' | 'audio' | 'document'
        filename: string
        caption?: string
        size?: number
        url: string
      }>
    }>>(`/api/groups/${folder}/sessions/${encodeURIComponent(sessionId)}/messages?userId=${encodeURIComponent(userId)}&agentName=${encodeURIComponent(agentName)}`),
  sessionNew: (folder: string, userId: string) =>
    orchPost<{ success: boolean; message: string }>(`/api/groups/${folder}/session/new`, { userId }),
  sessionSwitch: (folder: string, userId: string, sessionId: string, agentName = 'default') =>
    orchPost<{ success: boolean; message: string }>(`/api/groups/${folder}/session/switch`, { userId, sessionId, agentName }),
  sessionDelete: (folder: string, userId: string, sessionId: string) =>
    orchDel<{ success: boolean; message: string }>(`/api/groups/${folder}/session/${encodeURIComponent(sessionId)}?userId=${encodeURIComponent(userId)}`),
  sessionStats: (folder: string, sessionId: string, userId: string) =>
    orchGet<SessionContextStats>(`/api/groups/${folder}/session/${encodeURIComponent(sessionId)}/stats?userId=${encodeURIComponent(userId)}`),
  sessionCompact: (folder: string, sessionId: string, userId: string) =>
    orchPost<{ success: boolean; message: string }>(`/api/groups/${folder}/session/${encodeURIComponent(sessionId)}/compact`, { userId }),
  // ── Abort / Status ─────────────────────────────────────
  /** Abort the currently running AI prompt for a user. */
  groupAbort: (folder: string, userId: string, sessionId?: string) =>
    orchPost<{ success: boolean; message: string }>(`/api/groups/${folder}/abort`, { userId, ...(sessionId ? { sessionId } : {}) }),
  /** Check if AI is currently processing for a user. */
  groupProcessingStatus: (folder: string, userId: string) =>
    orchGet<{ isProcessing: boolean; processingStart?: number }>(`/api/groups/${folder}/status?userId=${encodeURIComponent(userId)}`),
  groupCreate: (body: {
    name: string; folder: string; trigger: string; model?: string;
    jid?: string; platform?: 'whatsapp' | 'telegram' | 'web'; selectedSkills?: string[]; selectedMcps?: string[];
    extraTools?: { apt?: string[]; pip?: string[]; npm?: string[] };
    ohMyOpencode?: boolean;
  }) => orchPost<{ jobId: string }>('/api/groups/create', body),

  modelProviders: () => orchGet<{ providers: ModelProvider[] }>('/api/models/providers'),

  chats: () => orchGet<ChatInfo[]>('/api/chats'),
  tasks: () => orchGet<ScheduledTask[]>('/api/tasks'),
  taskCreate: (folder: string, body: { prompt: string; schedule_type: string; schedule_value: string; context_mode?: string }) =>
    orchPost(`/api/groups/${folder}/tasks`, body),
  taskUpdate: (id: string, body: { prompt?: string; schedule_type?: string; schedule_value?: string }) =>
    orchPut(`/api/tasks/${id}`, body),
  taskTrigger: (id: string) => orchPost(`/api/tasks/${id}/trigger`),
  taskPause: (id: string) => orchPost(`/api/tasks/${id}/pause`),
  taskResume: (id: string) => orchPost(`/api/tasks/${id}/resume`),
  taskDelete: (id: string) => orchDel(`/api/tasks/${id}`),

  // ── Pi Orchestration 排程任務 ─────────────────────────────────────────────
  piScheduleTasks: (agentFolder?: string) =>
    orchGet<PiTask[]>(`/api/tasks${agentFolder ? `?agentFolder=${encodeURIComponent(agentFolder)}` : ''}`),
  piScheduleTaskCreate: (dto: PiTaskCreateDto) =>
    orchPost<PiTask>('/api/tasks', dto),
  piScheduleTaskUpdateStatus: (id: string, status: 'active' | 'paused' | 'cancelled') =>
    orchReq<{ ok: boolean }>(`/api/tasks/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }), headers: { 'Content-Type': 'application/json', ...getHeaders() } }),
  piScheduleTaskDelete: (id: string) =>
    orchDel<{ ok: boolean }>(`/api/tasks/${id}`),
  piScheduleTaskTrigger: (id: string) =>
    orchPost<{ runId: string }>(`/api/tasks/${id}/trigger`),
  piScheduleTaskRuns: (id: string, limit = 20) =>
    orchGet<PiTaskRun[]>(`/api/tasks/${id}/runs?limit=${limit}`),
  piSchedulableFolders: () =>
    orchGet<string[]>('/api/tasks/me/schedulable-folders'),

  userList: (folder: string, agentName = 'default') =>
    orchGet<UserSessionGroup[]>(`/api/groups/${folder}/sessions/all${agentName !== 'default' ? `?agentName=${encodeURIComponent(agentName)}` : ''}`),
  userDelete: (folder: string, userId: string) =>
    orchDel<{ success: boolean; deleted: { sessions: number; messages: number }; message: string }>(`/api/groups/${folder}/users/${encodeURIComponent(userId)}`),

  diagnosticDb: () => orchGet<DbDiagReport>('/api/diagnostic/db'),
  diagnosticSession: (folder: string, sessionId: string) =>
    orchGet<SessionDetailReport>(`/api/diagnostic/session/${encodeURIComponent(folder)}/${encodeURIComponent(sessionId)}`),

  // ── System Monitor ──────────────────────────────────────
  monitorLatest: () => orchGet<MonitorSnapshot>('/api/monitor/latest'),
  monitorHostMetrics: (params?: { from?: string; to?: string; limit?: number }) =>
    orchGet<MonitorHostRow[]>(`/api/monitor/host-metrics${buildQuery(params)}`),
  monitorContainerMetrics: (params?: { group?: string; container?: string; limit?: number }) =>
    orchGet<MonitorContainerRow[]>(`/api/monitor/container-metrics${buildQuery(params)}`),
  monitorProcessChecks: (params?: { group?: string; name?: string; alive?: boolean; limit?: number }) =>
    orchGet<MonitorProcessRow[]>(`/api/monitor/process-checks${buildQuery(params)}`),
  monitorAlerts: (params?: { severity?: string; category?: string; group?: string; resolved?: boolean; limit?: number }) =>
    orchGet<MonitorAlertRow[]>(`/api/monitor/alerts${buildQuery(params)}`),
  monitorRestartLog: (params?: { group?: string; limit?: number }) =>
    orchGet<MonitorRestartRow[]>(`/api/monitor/restart-log${buildQuery(params)}`),

  // ── Compose 控制 API（管理員限定）───────────────────────────────────────────
  composeServices: (env: ComposeEnv) =>
    orchGet<ComposeServicesResult>(`/api/compose/services?env=${env}`),
  composeStart: (serviceId: string, env: ComposeEnv) =>
    orchPost<ComposeActionResult>(`/api/compose/services/${encodeURIComponent(serviceId)}/start`, { env }),
  composeStop: (serviceId: string, env: ComposeEnv) =>
    orchPost<ComposeActionResult>(`/api/compose/services/${encodeURIComponent(serviceId)}/stop`, { env }),
  composeDown: (serviceId: string, env: ComposeEnv) =>
    orchPost<ComposeActionResult>(`/api/compose/services/${encodeURIComponent(serviceId)}/down`, { env }),
  composeRestart: (serviceId: string, env: ComposeEnv) =>
    orchPost<ComposeActionResult>(`/api/compose/services/${encodeURIComponent(serviceId)}/restart`, { env }),
  composeBuild: (serviceId: string, env: ComposeEnv) =>
    orchPost<ComposeActionResult>(`/api/compose/services/${encodeURIComponent(serviceId)}/build`, { env }),

  /**
   * SSE 串流版本：即時輸出 docker compose 操作的 stdout / stderr。
   * 一律走同源 /api/orchestration proxy，避免瀏覽器硬編碼主機 port、
   * CORS，以及 Web 跑在遠端或容器內時 localhost 指向錯誤。
   */
  composeStream: async function* (serviceId: string, action: string, env: ComposeEnv) {
    const res = await fetch(
      `${getOrchestrationBase()}/api/compose/services/${encodeURIComponent(serviceId)}/stream`,
      {
        method: 'POST',
        headers: { ...getHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ env, action }),
      },
    )
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText })) as { error?: string }
      throw new Error(err.error || res.statusText)
    }
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        // SSE 事件以 \n\n 分隔
        const parts = buf.split('\n\n')
        buf = parts.pop() ?? ''
        for (const part of parts) {
          let event = 'message'
          let dataStr = ''
          for (const line of part.trim().split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7).trim()
            else if (line.startsWith('data: ')) dataStr = line.slice(6)
          }
          if (dataStr) {
            try { yield { event, data: JSON.parse(dataStr) as unknown } }
            catch { yield { event, data: dataStr as unknown } }
          }
        }
      }
    } finally {
      reader.releaseLock()
    }
  },

  // ── Session Insight + Leaderboard ────────────────────────────────────────
  /**
   * 觸發 AI 分析此 session（SSE 串流）。
   * 回傳 AsyncGenerator，yield { type, message?, data? }
   * 直到 type==='result' 或 type==='error'。
   */
  piSessionAnalyzeStream: async function* (sessionId: string) {
    const url = `${getOrchestrationBase()}/api/sessions/${encodeURIComponent(sessionId)}/analyze`
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...getHeaders(), 'Content-Type': 'application/json' },
      body: '{}',
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText })) as { error?: string }
      throw new Error(err.error || res.statusText)
    }
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        const parts = buf.split('\n\n')
        buf = parts.pop() ?? ''
        for (const part of parts) {
          const line = part.split('\n').find(l => l.startsWith('data: '))
          if (!line) continue
          try { yield JSON.parse(line.slice(6)) as InsightSseEvent } catch { /* skip malformed */ }
        }
      }
    } finally {
      reader.releaseLock()
    }
  },
  /** 取得已存在的 insight（本人可看 draft/private） */
  piSessionInsight: (sessionId: string) =>
    orchGet<InsightRecord>(`/api/sessions/${encodeURIComponent(sessionId)}/analyze`),
  /** 更新公開狀態：public / private */
  piSessionInsightPublish: (sessionId: string, status: 'public' | 'private') =>
    orchPost<InsightRecord>(`/api/sessions/${encodeURIComponent(sessionId)}/analyze/publish`, { status }),
  /** 取得公開排行榜（分頁 + 篩選） */
  piLeaderboard: (params?: { agentId?: string; tag?: string; limit?: number; page?: number }) =>
    orchGet<LeaderboardResult>(`/api/leaderboard${buildQuery(params)}`),
  /** 對排行榜洞察投票「有幫助」 */
  piLeaderboardVote: (id: string) =>
    orchPost<{ ok: boolean }>(`/api/leaderboard/${encodeURIComponent(id)}/vote`),
}

export interface InsightUserPrompt {
  text: string
}
export interface InsightSuggestedPrompt {
  text: string
  why: string
}
export interface InsightQaPattern {
  situation: string
  approach: string
}
export type InsightStatus = 'draft' | 'private' | 'public'
export interface InsightRecord {
  id: string
  sessionId: string
  userId: string
  agentsInvolved: string[]
  turnCount: number
  a2aCount: number
  inputTokens: number
  outputTokens: number
  title: string | null
  summary: string | null
  userPrompts: InsightUserPrompt[]
  suggestedPrompts: InsightSuggestedPrompt[]
  qaPatterns: InsightQaPattern[]
  tags: string[]
  isPartial: boolean
  helpfulVotes: number
  status: InsightStatus
  score: number
  createdAt: string
  updatedAt: string
}
export interface LeaderboardResult {
  total: number
  items: InsightRecord[]
}
/** SSE 事件（來自 /api/sessions/:id/analyze） */
export type InsightSseEvent =
  | { type: 'progress'; message: string }
  | { type: 'result'; data: InsightRecord }
  | { type: 'error'; message: string }

// ── Diagnostic Types ─────────────────────────────────────
export interface DbDiagGroupReport {
  folder: string
  name: string
  platform: string
  messagesDb: {
    totalMessages: number
    byPlatform: Record<string, number>
    bySender: Record<string, number>
    withSessionId: number
    withoutSessionId: number
    distinctSessionIds: string[]
    distinctChatJids: string[]
  }
  opencodeDb: {
    totalSessions: number
    totalMessages: number
    /** opencode.db part ───`──ơ]─t─── token─B─u──I─s─B─u─㵲─G───^ */
    totalParts: number
    /** part.message_id ───s─b──── message ───t──── (───`──── 0) */
    orphanParts: number
    sessions: Array<{
      id: string
      createdAt: string
      messageCount: number
      userMessageCount: number
      assistantMessageCount: number
      /** ── session ─U─Ҧ─ part ──ơ]─t───/─u─㵥─Ҧ────e───q─^ */
      partCount: number
      latestInputTokens: number | null
      latestOutputTokens: number | null
      totalInputTokens: number
      totalOutputTokens: number
      messagesDbCount: number | null
      messagesDbUserCount: number | null
      messagesDbAssistantCount: number | null
    }>
  } | null
  statePointers: {
    sessionsJson: Record<string, string>
    runtimeSessionsByAgent: Record<string, string[]>
  }
  issues: Array<{
    severity: 'error' | 'warning' | 'info'
    code: string
    message: string
  }>
}

export interface DbDiagReport {
  generatedAt: string
  messagesDbPath: string
  messagesDbExists: boolean
  groups: DbDiagGroupReport[]
  summary: {
    totalGroups: number
    totalIssues: number
    errorCount: number
    warningCount: number
  }
}

export interface SessionDetailReport {
  folder: string
  sessionId: string
  opencodeSession: Record<string, unknown> | null
  opencodeMessages: Array<{
    id: string
    session_id: string
    time_created: number
    time_updated: number
    data: unknown
    parts: Array<{
      id: string
      message_id: string
      session_id: string
      time_created: number
      time_updated: number
      data: unknown
    }>
  }>
  opencodeTodos: Array<Record<string, unknown>>
  messagesDbRows: Array<Record<string, unknown>>
  errors: string[]
}

// ── Group Create SSE ─────────────────────────────────────
export function subscribeGroupCreateStream(
  jobId: string,
  onStep: (data: { step: string; label: string; status: string; error?: string }) => void,
  onDone: () => void,
  onError: (msg: string) => void,
) {
  const base = getOrchestrationBase()
  const key = getStorage(STORAGE_KEYS.apiKey, '')
  const url = `${base}/api/groups/create/${encodeURIComponent(jobId)}/stream${key ? `?apiKey=${encodeURIComponent(key)}` : ''}`
  const es = new EventSource(url)
  es.addEventListener('step', (e: Event) => {
    try { onStep(JSON.parse((e as MessageEvent).data)) } catch { /* ignore */ }
  })
  es.addEventListener('error_step', (e: Event) => {
    try {
      const d = JSON.parse((e as MessageEvent).data)
      onStep({ ...d, status: 'error' })
      onError(d.error || '─B─J────')
    } catch { /* ignore */ }
    es.close()
  })
  es.addEventListener('done', () => { es.close(); onDone() })
  es.onerror = () => { es.close(); onError('──y─s─u───_') }
  return () => es.close()
}

// ── WebSocket ─────────────────────────────────────────────
export function createWsConnection(
  onMessage: (ev: { type: string; data?: unknown }) => void,
  onStateChange?: (connected: boolean) => void,
) {
  let ws: WebSocket | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false

  function connect() {
    if (stopped) return
    const base = getOrchestrationBase().replace(/^http/, 'ws')
    const key = getStorage(STORAGE_KEYS.apiKey, '')
    ws = new WebSocket(`${base}/api/ws${key ? `?apiKey=${encodeURIComponent(key)}` : ''}`)

    ws.onopen = () => {
      onStateChange?.(true)
      ws?.send(JSON.stringify({ type: 'subscribe', channels: ['status', 'logs', 'questions', 'orch_board', 'media', 'sys_monitor'] }))
    }
    ws.onmessage = (e) => {
      try { onMessage(JSON.parse(e.data)) } catch { /* ignore */ }
    }
    ws.onclose = () => {
      onStateChange?.(false)
      if (!stopped) timer = setTimeout(connect, 3000)
    }
    ws.onerror = () => ws?.close()
  }

  connect()
  return {
    send: (data: unknown) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(data)),
    close: () => { stopped = true; if (timer) clearTimeout(timer); ws?.close() },
  }
}

// ── System Monitor Types ──────────────────────────────────
export interface MonitorHostRow {
  id: number
  collected_at: string
  cpu_percent: number
  cpu_cores: number
  mem_total_mb: number
  mem_used_mb: number
  mem_percent: number
  disk_info: Array<{ path: string; totalGb: number; usedGb: number; percent: number }>
  network_info: Array<{ iface: string; rxMbS: number; txMbS: number }>
}

export interface MonitorContainerRow {
  id: number
  collected_at: string
  container_id: string
  container_name: string
  group_name: string | null
  status: string
  cpu_percent: number
  mem_used_mb: number
  mem_limit_mb: number
  mem_percent: number
  net_rx_mb: number
  net_tx_mb: number
  disk_read_mb: number
  disk_write_mb: number
}

export interface MonitorProcessRow {
  id: number
  checked_at: string
  name: string
  type: string
  group_name: string | null
  is_alive: boolean
  response_ms: number | null
  container_name: string | null
  details: string | null
}

export interface MonitorAlertRow {
  id: number
  created_at: string
  severity: 'warn' | 'critical'
  category: string
  source: string
  group_name: string | null
  message: string
  metric_value: number | null
  threshold: number | null
  is_resolved: boolean
}

export interface MonitorRestartRow {
  id: number
  restarted_at: string
  container_name: string
  group_name: string | null
  reason: string
  method: string
  success: boolean
  error_message: string | null
}

export interface MonitorSnapshot {
  host: MonitorHostRow | null
  containers: MonitorContainerRow[]
  processes: MonitorProcessRow[]
  activeAlerts: MonitorAlertRow[]
}

// ── Helpers ───────────────────────────────────────────────
export function fmtBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

export function fmtUptime(seconds: number) {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return h > 0 ? `${h}h ${m}m` : `${m}m`
}


// ── Compose 控制 API 型別 ────────────────────────────────────────────────────
export type ComposeEnv = 'dev' | 'qas' | 'prod'

export interface ComposeServiceInfo {
  serviceId: string
  containerName: string
  composeFile: string
  name: string
  port: number
  description: string
  status: 'running' | 'stopped' | 'restarting' | 'paused' | 'exited' | 'unknown'
  exitCode?: number
  startedAt?: string
  finishedAt?: string
}

export interface ComposeServicesResult {
  env: ComposeEnv
  composeFile: string
  services: ComposeServiceInfo[]
}

export interface ComposeActionResult {
  success: boolean
  serviceId: string
  action: 'start' | 'stop' | 'down' | 'restart' | 'build'
  stdout?: string
  stderr?: string
}
