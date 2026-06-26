// ── API base ─────────────────────────────────────────────
import { STORAGE_KEYS, getStorage } from './storage'

const getOrchestrationBase = () => {
  // nanoclaw-pi-web: /api/orchestration proxy → orchestrator (port 9000)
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
const orchDel = <T>(path: string) => orchReq<T>(path, { method: 'DELETE' })

function buildQuery(params?: Record<string, unknown>): string {
  if (!params) return ''
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== null)
  if (entries.length === 0) return ''
  return '?' + entries.map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&')
}

// ── Types ─────────────────────────────────────────────────

export interface SessionListItem {
  id: string
  createdAt: string
  lastActiveAt?: string
  firstPrompt?: string
  summary?: string
  isCurrent: boolean
  agentId?: string
  turnCount?: number
  tokenUsage?: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    totalCostUsd: number
  }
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

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  timestamp: string
  sessionId?: string
}

export interface UploadedFileMeta {
  fileId: string
  originalName: string
  mimeType: string
  sizeBytes: number
  uploadedBy: string
  uploadedAt: number
  isShared: boolean
}

export interface WorkspaceFile {
  name: string
  relativePath: string
  size: number
  modifiedAt: number
}

// nanoclaw-pi 的 SessionRecord 用 sessionId(非 id)、createdAt 為 number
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
    turnCount: raw.turnCount as number | undefined,
    tokenUsage: raw.tokenUsage as SessionListItem['tokenUsage'] | undefined,
  }
}

// ── API Methods ───────────────────────────────────────────
export const api = {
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
    orchDel<{ success: boolean }>(`/api/sessions/${encodeURIComponent(id)}`),
  /** 取得 session context token 用量（切換 session 時初始化進度條用） */
  piSessionStats: (sessionId: string, agentId?: string) => {
    const qs = agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''
    return orchGet<{ sessionId: string; contextUsage: { tokens: number | null; contextWindow: number; percent: number | null } | null }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/stats${qs}`
    ).catch(() => ({ sessionId, contextUsage: null }))
  },
  piMessages: (sessionId: string, agentId?: string) => {
    const qs = agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''
    return orchGet<ChatMessage[]>(`/api/sessions/${encodeURIComponent(sessionId)}/messages${qs}`)
      .catch(() => [] as ChatMessage[])
  },

  /** 手動觸發 context 壓縮，回傳 SSE Response（呼叫方自行讀取串流） */
  piCompact: (sessionId: string, agentId?: string, customInstructions?: string, signal?: AbortSignal): Promise<Response> => {
    const token = getStorage(STORAGE_KEYS.memberToken) || getStorage(STORAGE_KEYS.apiKey, 'dev-key')
    return fetch(`${getOrchestrationBase()}/api/messages/compact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ sessionId, agentId, customInstructions }),
      signal,
    })
  },

  // Workspace files (agent-generated files in /workspace)
  piWorkspaceFiles: (sessionId: string, agentId?: string) =>
    orchGet<WorkspaceFile[]>(`/api/sessions/${encodeURIComponent(sessionId)}/workspace${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`)
      .catch(() => [] as WorkspaceFile[]),
  piWorkspaceDownloadUrl: (sessionId: string, relativePath: string, agentId?: string) =>
    `${getOrchestrationBase()}/api/sessions/${encodeURIComponent(sessionId)}/workspace/${relativePath.split('/').map(encodeURIComponent).join('/')}${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`,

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
  /** Session-bound 上傳：本機 session 存 Pi，跨主機 session 自動 proxy 到遠端 */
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
  /** 取得指定 session 上傳的檔案（跨主機 session 會 proxy 到遠端） */
  piSessionFiles: (sessionId: string, agentId?: string) =>
    orchGet<UploadedFileMeta[]>(`/api/sessions/${encodeURIComponent(sessionId)}/files${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`)
      .catch(() => [] as UploadedFileMeta[]),
  piFileDelete: (id: string) => orchDel<{ ok: boolean }>(`/api/files/${encodeURIComponent(id)}`),
  piFileDownloadUrl: (id: string) => `${getOrchestrationBase()}/api/files/${encodeURIComponent(id)}`,
  /** Session-bound 下載：跨主機 session 自動 proxy 到遠端回傳 */
  piSessionFileDownloadUrl: (sessionId: string, fileId: string, agentId?: string) =>
    `${getOrchestrationBase()}/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(fileId)}${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`,
  /** Session-bound 刪除：本機 session 刪 Pi，跨主機 session 自動 proxy 到遠端 */
  piSessionFileDelete: (sessionId: string, fileId: string, agentId?: string) =>
    orchDel<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(fileId)}${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`),
  /** 刪除 AI 產出的 workspace 檔案（依 agentId 路由到正確 runner） */
  piWorkspaceFileDelete: (sessionId: string, relativePath: string, agentId?: string) =>
    orchDel<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/workspace/${relativePath.split('/').map(encodeURIComponent).join('/')}${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`),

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

  // ── Compose 控制 API（管理員限定）───────────────────────────────────────────
  composeServices: (env: ComposeEnv) =>
    orchGet<ComposeServicesResult>(`/api/compose/services?env=${env}`),

  /**
   * SSE 串流版本：即時輸出 docker compose 操作的 stdout / stderr
   * 回傳 AsyncGenerator，yield { event, data } 直到操作完成
   *
   * Vite dev-server proxy（http-proxy）會緩衝 chunked transfer encoding，
   * 導致 SSE 事件全部積在最後才送出。
   * 解決方法：dev 模式直連 orchestrator port 9000，繞過 proxy。
   * 生產環境前端與後端同 origin，走相對路徑即可。
   */
  composeStream: async function* (serviceId: string, action: string, env: ComposeEnv) {
    // dev (Vite port 5174): 直連 orchestrator 避免 proxy 緩衝 SSE
    const streamBase = (import.meta.env as { DEV?: boolean }).DEV
      ? 'http://localhost:9000'
      : getOrchestrationBase()
    const res = await fetch(
      `${streamBase}/api/compose/services/${encodeURIComponent(serviceId)}/stream`,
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
