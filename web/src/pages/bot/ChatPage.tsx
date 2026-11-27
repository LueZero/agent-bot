import { memo, useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react'
import {
  api,
  parseExecutionBudgets,
  watchExecutionStream,
  type ClientExecutionBudgets,
  type ActiveContextActivity,
  type SessionStatsResponse,
  type SessionListItem,
  type ChatMessage,
  type AgentInfo,
  type UploadedFileMeta,
  type WorkspaceFile,
  type InsightRecord,
} from '../../lib/api'
import {
  Send, Plus, Trash2, MessageSquare, ChevronLeft, Loader2, Bot,
  ChevronDown, AlertCircle, Paperclip, X, FileText, Download, DatabaseZap, Image, Eye, CalendarClock, StopCircle, Sparkles,
  Folder, FolderOpen,
} from 'lucide-react'
import SchedulerPanel from './SchedulerPanel'
import {
  AgentExecutionBlocks,
  type LiveExecutionEvent,
} from '../../components/bot/AgentExecutionBlocks'
import { useAuth } from '../../context/AuthContext'
import { useApp } from '../../context/AppContext'
import clsx from 'clsx'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { getStorage, setStorage, STORAGE_KEYS } from '../../lib/storage'
import { delegationDisplayName } from '../../lib/delegation'
import { openMessageStream } from '../../lib/message-stream'

// ── Trace types ──────────────────────────────────────────────────────────────

type TraceEvent = LiveExecutionEvent

interface TaskBudgetView {
  turns: number
  maxTurns: number
  toolCalls: number
  maxToolCalls: number
  toolResults?: number
  toolErrors?: number
  stopReason?: string
}

// ── File card (AI-generated file) ────────────────────────────────────────────

export interface FileCardMeta {
  name: string
  relativePath: string
  mimeType: string
  sizeBytes: number
  /** 由 link_file 工具產生的入口檔案下載路徑 */
  downloadPath?: string
  /** 圖片類型由工具設為 true，前台收到後直接載入預覽。 */
  previewByDefault?: boolean
}

// ── Component ─────────────────────────────────────────────────────────────────

/** 從陣列尾部找第一個符合條件的 index（相容 ES2021 以下） */
function findLastIdx<T>(arr: T[], pred: (e: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (pred(arr[i])) return i
  }
  return -1
}

/** 帶 Authorization header 的下載（繞過 <a href> 無法帶 token 的問題） */
async function downloadWithAuth(url: string, filename: string) {
  const { getStorage, STORAGE_KEYS } = await import('../../lib/storage')
  const token = getStorage(STORAGE_KEYS.memberToken) || getStorage(STORAGE_KEYS.apiKey, 'dev-key')
  const res = await fetch(url, token ? { headers: { Authorization: `Bearer ${token}` } } : {})
  if (!res.ok) { console.error('[download]', res.status, url); return }
  const blob = await res.blob()
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = filename
  a.click()
  URL.revokeObjectURL(a.href)
}

function fetchWorkspaceWithAuth(url: string, signal?: AbortSignal) {
  const token = getStorage(STORAGE_KEYS.memberToken) || getStorage(STORAGE_KEYS.apiKey, 'dev-key')
  return fetch(url, {
    ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    ...(signal ? { signal } : {}),
  })
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * ReactMarkdown components factory
 *
 * 攔截 ```file-card 程式碼區塊，渲染為可互動的 FileCard 元件。
 * 相對檔案路徑由入口使用者檔案 API 提供下載。
 */
function makeAiMarkdownComponents(sessionId: string, agentId: string) {
  return {
    code({ className, children, ...props }: React.ComponentPropsWithoutRef<'code'> & { inline?: boolean }) {
      const match = /language-(\w[\w-]*)/.exec(className ?? '')
      const lang = match?.[1]

      // ── file-card 區塊：渲染為 FileCard 元件 ────────────────────────────
      if (lang === 'file-card') {
        const raw = String(children).trim()
        try {
          const meta: FileCardMeta = JSON.parse(raw)
          if (meta.name && meta.relativePath) {
            return (
              <FileCard
                card={meta}
                sessionId={sessionId}
                agentId={agentId}
              />
            )
          }
        } catch { /* JSON 解析失敗，fallback 到正常程式碼區塊 */ }
      }

      // ── 一般程式碼區塊：直接輸出（rehype-highlight 已加好 class） ────────
      return (
        <code className={className} {...props}>
          {children}
        </code>
      )
    },
  }
}

export default function ChatPage() {
  const { member } = useAuth()
  const { apiConnected } = useApp()

  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [selectedAgentId, setSelectedAgentId] = useState<string>(
    () => getStorage(STORAGE_KEYS.chatAgentId)
  )
  const [showAgentPicker, setShowAgentPicker] = useState(false)

  const [sessions, setSessions] = useState<SessionListItem[]>([])
  const [activeSession, setActiveSession] = useState<SessionListItem | null>(null)
  const activeSessionKeyRef = useRef('')
  activeSessionKeyRef.current = activeSession
    ? `${activeSession.id}:${activeSession.agentId ?? ''}`
    : ''
  const [loadingSessions, setLoadingSessions] = useState(true)

  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [loadingMessages, setLoadingMessages] = useState(false)

  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [streamContent, setStreamContent] = useState('')
  const [streamError, setStreamError] = useState<string | null>(null)

  // 記錄 sending 持續秒數，用於慢回應提示（代理人閒置/冷啟動時警示使用者）
  const [sendingElapsed, setSendingElapsed] = useState(0)

  // Trace state
  const [liveTrace, setLiveTrace] = useState<TraceEvent[]>([])
  const liveTraceRef = useRef<TraceEvent[]>([])
  const abortRef = useRef<AbortController | null>(null)
  const activeRunRef = useRef<string | null>(null)
  const lastRunRef = useRef<{ runId: string; sessionId: string; agentId?: string; budgets?: ClientExecutionBudgets } | null>(null)
  // Start open on desktop, closed on mobile
  const [showSidebar, setShowSidebar] = useState(() => typeof window !== 'undefined' ? window.innerWidth >= 768 : true)
  const messageListRef = useRef<HTMLDivElement>(null)
  const shouldAutoFollowRef = useRef(true)
  const initialScrollPendingRef = useRef(true)
  const previousScrollTopRef = useRef(0)
  const touchStartYRef = useRef<number | null>(null)

  // Textarea auto-grow ref
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  // File upload state
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [pendingFiles, setPendingFiles] = useState<UploadedFileMeta[]>([])
  const [uploading, setUploading] = useState(false)
  const [fileList, setFileList] = useState<UploadedFileMeta[]>([])
  // Workspace files (AI-generated, downloadable)
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFile[] | null>(null)
  useEffect(() => { setWorkspaceFiles(fileList.map(f => ({ name: f.originalName, relativePath: f.relativePath ?? f.originalName, size: f.sizeBytes, modifiedAt: f.uploadedAt }))) }, [fileList])

  // Prompt templates autocomplete
  // 分離的提示詞與技能 state
  const [promptTemplates, setPromptTemplates] = useState<{ source: 'prompt'; name: string; description?: string; argumentHint?: string }[]>([])
  const [skillTemplates,  setSkillTemplates]  = useState<{ source: 'skill';  name: string; description?: string; argumentHint?: string }[]>([])
  const [showPromptMenu, setShowPromptMenu] = useState(false)
  const [promptMenuIdx, setPromptMenuIdx] = useState(0)
  // 已選取的指令 chip（選取後輸入框變「chip + 參數」模式）
  const [selectedCmd, setSelectedCmd] = useState<{ name: string; source: 'prompt' | 'skill' } | null>(null)

  // 合併顯示用（prompt 先、skill 後），已選 chip 時不顯示
  const filteredPrompts = useMemo(() => {
    if (selectedCmd) return []
    const q = (input.startsWith('/') && !input.includes(' ')) ? input.slice(1).toLowerCase() : ''
    const all = [...promptTemplates, ...skillTemplates]
    return all.filter(t =>
      !q ||
      t.name.toLowerCase().includes(q) ||
      (t.description ?? '').toLowerCase().includes(q),
    )
  }, [promptTemplates, skillTemplates, input, selectedCmd])

  // Manual compaction
  const [compacting, setCompacting] = useState(false)

  // Scheduler panel
  const [showScheduler, setShowScheduler] = useState(false)
  const canSchedule = member?.is_admin || (member?.permissions ?? []).some((p: any) => p.canSchedule)

  // Session Insight
  const [analyzingId, setAnalyzingId] = useState<string | null>(null)
  const [analyzeProgress, setAnalyzeProgress] = useState<string[]>([])
  const [insightModal, setInsightModal] = useState<InsightRecord | null>(null)

  // Token usage per AI message (messageId → usage)
  const [messageUsages, setMessageUsages] = useState<Map<string, { inputTokens: number; outputTokens: number; cacheReadTokens: number; totalCostUsd: number }>>(new Map())
  const pendingUsageRef = useRef<{ inputTokens: number; outputTokens: number; cacheReadTokens: number; totalCostUsd: number } | null>(null)

  // Context window 追蹤（用於 token 進度條）
  const [contextWindowForAgent, setContextWindowForAgent] = useState<number | null>(null)
  const [lastInputTokens, setLastInputTokens] = useState<number | null>(null)
  const [reservedContextTokens, setReservedContextTokens] = useState(0)
  const [lastTaskBudget, setLastTaskBudget] = useState<TaskBudgetView | null>(null)
  const [activeContextActivity, setActiveContextActivity] = useState<ActiveContextActivity | null>(null)
  const [contextDetailsExpanded, setContextDetailsExpanded] = useState(false)
  // 記錄待補 tokensAfter 的壓縮事件 index（等下一個 done 事件填入）
  const pendingCompactionIdxRef = useRef<number | null>(null)

  const applySessionStats = useCallback((
    stats: SessionStatsResponse,
    preserveRuntimeStopReason = false,
  ) => {
    if (stats.contextUsage?.contextWindow) {
      setContextWindowForAgent(stats.contextUsage.contextWindow)
    }
    if (stats.contextUsage?.tokens !== null && stats.contextUsage?.tokens !== undefined) {
      setLastInputTokens(stats.contextUsage.tokens)
    }
    setReservedContextTokens(stats.contextBudget?.reservedTokens ?? 0)
    setActiveContextActivity(stats.activeContextActivity)
    setLastTaskBudget(previous => stats.lastPromptActivity
      ? {
          ...stats.lastPromptActivity,
          ...(preserveRuntimeStopReason && previous?.stopReason
            ? { stopReason: previous.stopReason }
            : {}),
        }
      : null)
  }, [])

  const refreshSessionStats = useCallback(async (
    session: SessionListItem,
    preserveRuntimeStopReason = false,
  ) => {
    const stats = await api.piSessionStats(session.id, session.agentId ?? undefined)
    if (activeSessionKeyRef.current !== `${session.id}:${session.agentId ?? ''}`) return
    applySessionStats(stats, preserveRuntimeStopReason)
  }, [applySessionStats])

  const loadAgents = useCallback(async () => {
    try {
      const list = await api.agents()
      setAgents(list)
      if (list.length > 0) {
        // 優先恢復儲存的 agent，否則選第一個
        const saved = getStorage(STORAGE_KEYS.chatAgentId)
        // 初始化 contextWindow
        const firstAgent = list.find(a => a.id === saved) ?? list[0]
        if (firstAgent?.contextWindow) setContextWindowForAgent(firstAgent.contextWindow)
        const found = saved ? list.find(a => a.id === saved) : null
        const activeId = found ? saved : list[0].id
        setSelectedAgentId(activeId)
        // 載入該代理人的提示詞模板
        api.piAgentPrompts(activeId).then(setPromptTemplates).catch(() => {})
        api.piAgentSkills(activeId).then(setSkillTemplates).catch(() => {})
      }
    } catch { /* ignore */ }
  }, [])

  // 初次掛載時載入 agents
  useEffect(() => { loadAgents() }, [loadAgents])

  // apiConnected 狀態追蹤 ref（在 loadSessions 定義後的 useEffect 中使用）
  const prevApiConnectedRef = useRef(false)

  const loadSessions = useCallback(async (agentId?: string) => {
    try {
      const list = await api.piSessions(agentId)
      setSessions(list)
      // 恢復上次使用的 session，找不到就選第一個
      const savedId = getStorage(STORAGE_KEYS.chatSessionId)
      const saved = savedId ? list.find(s => s.id === savedId) : null
      setActiveSession(saved ?? list[0] ?? null)
    } catch { /* ignore */ }
    finally { setLoadingSessions(false) }
  }, [])

  useEffect(() => { loadSessions(selectedAgentId || undefined) }, [loadSessions, selectedAgentId])

  // apiConnected 從 false 轉 true 時（Orchestrator/容器重啟後恢復）：
  // 無條件重新載入 agents + sessions，確保前端狀態與伺服器同步，
  // 避免使用過期的 endpoint 或遺失的 session 導致串流失效
  useEffect(() => {
    if (apiConnected && !prevApiConnectedRef.current) {
      loadAgents()
      loadSessions(selectedAgentId || undefined)
    }
    prevApiConnectedRef.current = apiConnected
  }, [apiConnected, loadAgents, loadSessions, selectedAgentId])

  useEffect(() => {
    if (!activeSession) return
    let cancelled = false
    initialScrollPendingRef.current = true
    shouldAutoFollowRef.current = true
    setLoadingMessages(true)
    // 切換 session 時取消進行中的 SSE 串流，並重設 sending/compacting 狀態
    // 避免舊 session 的非同步 operation 讓新 session 的按鈕維持 disabled
    abortRef.current?.abort()
    setSending(false)
    setCompacting(false)
    // 切換 session 時清除 trace 狀態；file-card 由訊息中的標記直接還原。
    setLiveTrace([])
    liveTraceRef.current = []
    // 切換 session 時重設 token 顯示，等 stats 回來後再填入
    setLastInputTokens(null)
    setReservedContextTokens(0)
    setLastTaskBudget(null)
    setActiveContextActivity(null)
    api.piMessages(activeSession.id, activeSession.agentId ?? undefined)
      .then(items => { if (!cancelled) setMessages(items) })
      .catch(() => {})
      .finally(() => { if (!cancelled) setLoadingMessages(false) })
    // 拉取 session 的 context token 用量，立即顯示正確的進度條
    refreshSessionStats(activeSession)
      .catch(() => {})
    return () => { cancelled = true }
  }, [activeSession?.id, activeSession?.agentId, refreshSessionStats])

  useEffect(() => {
    if (loadingMessages) return
    const isInitialScroll = initialScrollPendingRef.current
    if (!isInitialScroll && !shouldAutoFollowRef.current) return

    const frame = window.requestAnimationFrame(() => {
      const list = messageListRef.current
      if (!list) return
      if (!isInitialScroll && !shouldAutoFollowRef.current) return
      list.scrollTop = list.scrollHeight
      previousScrollTopRef.current = list.scrollTop
      shouldAutoFollowRef.current = true
      if (isInitialScroll) initialScrollPendingRef.current = false
    })
    return () => window.cancelAnimationFrame(frame)
  }, [loadingMessages, messages, streamContent, liveTrace, streamError])

  const handleMessageListScroll = useCallback(() => {
    const list = messageListRef.current
    if (!list) return
    const distanceFromBottom = list.scrollHeight - list.scrollTop - list.clientHeight
    const movedUp = list.scrollTop < previousScrollTopRef.current - 1
    previousScrollTopRef.current = list.scrollTop

    if (movedUp) {
      shouldAutoFollowRef.current = false
      return
    }
    // 使用者必須確實回到底部，才重新啟用串流跟隨；避免剛往上滑
    // 仍落在寬鬆門檻內，而立刻被下一個 token 拉回底部。
    if (distanceFromBottom <= 4) shouldAutoFollowRef.current = true
  }, [])

  // All Sessions and Agents share the same user file tree.
  useEffect(() => {
    // null = 載入中；[] = 無檔案（含無 session）
    setWorkspaceFiles(null)
    api.piFiles().then(files => { setFileList(files); setWorkspaceFiles(files.map(f => ({ name: f.originalName, relativePath: f.relativePath ?? f.originalName, size: f.sizeBytes, modifiedAt: f.uploadedAt }))) }).catch(() => setWorkspaceFiles([]))
  }, [activeSession?.id])

  // 載入已上傳的檔案清單（依 session 查詢：跨主機 session 自動返回遠端檔案）
  useEffect(() => {
    if (activeSession) {
      api.piFiles().then(setFileList).catch(() => setFileList([]))
    } else {
      // 尚未建立 session 時回視本機所有檔案
      api.piFiles().then(setFileList).catch(() => setFileList([]))
    }
  }, [activeSession?.id, member?.id])

  // 持久化選擇的 agent 和 session
  useEffect(() => {
    if (selectedAgentId) setStorage(STORAGE_KEYS.chatAgentId, selectedAgentId)
  }, [selectedAgentId])

  useEffect(() => {
    if (activeSession?.id) setStorage(STORAGE_KEYS.chatSessionId, activeSession.id)
  }, [activeSession?.id])

  // Textarea 自動增高
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`
  }, [input])

  // 追蹤 sending 等待時間，用於顯示慢回應提示（代理人閒置/冷啟動場景）
  useEffect(() => {
    if (!sending) { setSendingElapsed(0); return }
    const start = Date.now()
    const id = setInterval(() => setSendingElapsed(Math.floor((Date.now() - start) / 1000)), 1000)
    return () => clearInterval(id)
  }, [sending])

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? [])
    if (files.length === 0) return
    e.target.value = ''
    setUploading(true)
    try {
      // 使用者共用檔案上傳，與目前 Session 或 Agent 所在主機無關。
      const settled = await Promise.allSettled(
        files.map(f => api.piFileUpload(f))
      )
      const results = settled.flatMap(r => r.status === 'fulfilled' ? [r.value] : [])
      const failed = settled.flatMap((r, i) => r.status === 'rejected'
        ? [`${files[i].name}：${r.reason instanceof Error ? r.reason.message : String(r.reason)}`]
        : [])
      if (results.length) {
        setPendingFiles(prev => [...prev, ...results])
        setFileList(prev => [...prev, ...results])
      }
      if (failed.length) setStreamError(`檔案上傳失敗：${failed.join('；')}`)
    } catch (err: any) {
      console.error('[file-upload]', err)
      setStreamError(`檔案上傳失敗：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setUploading(false)
    }
  }

  const inspectRun = async (sessionId: string, runId: string, agentId?: string): Promise<string> => {
    try {
      const budgets = lastRunRef.current?.runId === runId ? lastRunRef.current.budgets : undefined
      const state = await api.piRunState(sessionId, runId, agentId, budgets?.controlTimeoutMs)
      if (state.status === 'cancelling') return '狀態確認：已要求取消，但工作尚未確認停止；Session 保持鎖定，請勿重送。'
      if (state.status === 'running') return '狀態確認：工作仍在執行，可按停止；請勿重送可能產生副作用的操作。'
      if (state.status === 'done') return '狀態確認：執行已完成，請先重新載入歷史，避免重複執行。'
      if (state.status === 'error') {
        const code = state.errorCode ?? 'ERROR'
        if (code === 'CANCELLED' || code === 'TIMEOUT') {
          return `狀態確認：工作已停止（${code}）。可在同一對話接續，但已產生的外部操作不會回滾。`
        }
        if (code === 'INTERRUPTED' || code === 'RUNNER_RESTARTED') {
          return `狀態確認：結果未送達（${code}），服務中斷前的工作可能只完成一部分，委派對象也可能仍在處理；請先確認檔案或外部操作結果，再決定是否重送。`
        }
        if (code === 'STOP_UNCONFIRMED' || code === 'STATE_UNAVAILABLE' || code === 'RUN_STATE_FAILED') {
          return `狀態未確認（${code}）：無法確認工作已停止，可稍後按停止再次核對，請勿直接重送原操作。`
        }
        return `狀態確認：執行失敗並已結束（${code}）。可在同一對話接續，但已產生的外部操作不會回滾。`
      }
      return '執行狀態尚未確認，可按停止再次核對，請勿直接重送原操作。'
    } catch (error) {
      console.warn('Run state could not be confirmed', error)
      return '無法取得執行狀態，可按停止再次核對；目前不能確認工作已停止。'
    }
  }

  const handleSend = async () => {
    if (activeSession?.readOnly) {
      setStreamError('委派 Session 為唯讀，請回到父對話繼續。')
      return
    }
    // 分流處理：
    //   prompt  → /name [args]   （pi runner 解析 slash 指令）
    //   skill   → skill:name [args]  （pi runner 的 skill 呼叫格式）
    //   一般   → 純文字
    let text: string
    if (selectedCmd) {
      const args = input.trim()
      if (selectedCmd.source === 'skill') {
        // skill 呼叫：尚未選取 chip 時 name 已經是純名稱（無 skill: 前置）
        text = `/skill:${selectedCmd.name}${args ? ' ' + args : ''}`
      } else {
        text = `/${selectedCmd.name}${args ? ' ' + args : ''}`
      }
    } else {
      text = input.trim()
    }
    if (!text || sending || !activeSession) return
    setInput('')
    setSelectedCmd(null)
    const fileRefs = pendingFiles.flatMap(f => f.fileRef ? [f.fileRef] : [])
    const attachmentIds = pendingFiles.filter(f => !f.fileRef).map(f => f.fileId)
    setPendingFiles([])
    shouldAutoFollowRef.current = true
    setSending(true)
    setLastTaskBudget(null)
    setStreamContent('')
    setStreamError(null)

    // 重置 trace
    liveTraceRef.current = []
    setLiveTrace([])

    const tempMsg: ChatMessage = {
      id: `temp-${Date.now()}`,
      role: 'user',
      content: text,
      timestamp: new Date().toISOString(),
    }
    setMessages(prev => [...prev, tempMsg])

    abortRef.current?.abort()
    const abort = new AbortController()
    abortRef.current = abort
    const runId = crypto.randomUUID()
    activeRunRef.current = runId
    lastRunRef.current = { runId, sessionId: activeSession.id, agentId: activeSession.agentId ?? undefined }

    const token = getStorage(STORAGE_KEYS.memberToken) || getStorage(STORAGE_KEYS.apiKey, 'dev-key')

    let watchdog: ReturnType<typeof watchExecutionStream> | undefined
    try {
      const { client } = await api.piRuntimePolicy(abort.signal)
      if (lastRunRef.current?.runId === runId) lastRunRef.current.budgets = client
      watchdog = watchExecutionStream(abort, client.controlTimeoutMs)
      const res = await openMessageStream('/api/orchestration/api/messages/send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({ sessionId: activeSession.id, message: text, attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined, fileRefs: fileRefs.length > 0 ? fileRefs : undefined, agentId: selectedAgentId, runId }),
        signal: abort.signal,
      })

      if (!res.ok) {
        let errMsg = `HTTP ${res.status}`
        try { const j = await res.json() as any; errMsg = j.error ?? errMsg } catch { /* ignore */ }
        setStreamError(errMsg)
        setSending(false)
        return
      }
      if (!res.body) { setSending(false); return }

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      let streamText = ''

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        watchdog.reset()
        buf += decoder.decode(value, { stream: true })
        const lines = buf.split('\n')
        buf = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue
          try {
            const evt = JSON.parse(line.slice(6)) as Record<string, unknown>
            switch (evt.type) {
              case 'session_start':
                if (evt.client && lastRunRef.current?.runId === runId) {
                  lastRunRef.current.budgets = parseExecutionBudgets(evt.client)
                  watchdog.dispose()
                  watchdog = watchExecutionStream(abort, lastRunRef.current.budgets.controlTimeoutMs)
                }
                break
              case 'text_start': {
                const existingText = findLastIdx(
                  liveTraceRef.current,
                  event => (event.type === 'final' || event.type === 'commentary') && !event.endedAt,
                )
                const blockId = String(
                  evt.blockId
                    ?? (existingText >= 0
                      ? liveTraceRef.current[existingText].id
                      : `${evt.runId ?? activeSession.id}:text:${Date.now()}`),
                )
                if (!liveTraceRef.current.some(event => event.id === blockId)) {
                  liveTraceRef.current = [
                    ...liveTraceRef.current,
                    {
                      id: blockId,
                      type: 'final',
                      name: '回答',
                      content: '',
                      startedAt: Date.now(),
                    },
                  ]
                  setLiveTrace(liveTraceRef.current)
                }
                break
              }

              case 'text_delta': {
                const delta = (evt.delta as string) ?? ''
                streamText += delta
                setStreamContent(streamText)
                const providedId = typeof evt.blockId === 'string' ? evt.blockId : undefined
                let textIndex = providedId
                  ? findLastIdx(liveTraceRef.current, event => event.id === providedId)
                  : -1
                if (textIndex < 0) {
                  textIndex = findLastIdx(
                    liveTraceRef.current,
                    event => (event.type === 'final' || event.type === 'commentary') && !event.endedAt,
                  )
                }
                if (textIndex >= 0) {
                  liveTraceRef.current = liveTraceRef.current.map((event, index) =>
                    index === textIndex
                      ? { ...event, content: (event.content ?? '') + delta }
                      : event
                  )
                } else {
                  liveTraceRef.current = [
                    ...liveTraceRef.current,
                    {
                      id: providedId ?? `${evt.runId ?? activeSession.id}:text:${Date.now()}`,
                      type: 'final',
                      name: '回答',
                      content: delta,
                      startedAt: Date.now(),
                    },
                  ]
                }
                setLiveTrace(liveTraceRef.current)
                break
              }

              case 'text_end': {
                const providedId = typeof evt.blockId === 'string' ? evt.blockId : undefined
                const textIndex = findLastIdx(
                  liveTraceRef.current,
                  event => (providedId ? event.id === providedId : event.type === 'final') && !event.endedAt,
                )
                if (textIndex >= 0) {
                  liveTraceRef.current = liveTraceRef.current.map((event, index) =>
                    index === textIndex ? { ...event, endedAt: Date.now() } : event
                  )
                  setLiveTrace(liveTraceRef.current)
                }
                break
              }

              case 'thinking_start': {
                const blockId = String(evt.blockId ?? `${evt.runId ?? activeSession.id}:thinking:${Date.now()}`)
                liveTraceRef.current = [
                  ...liveTraceRef.current,
                  { id: blockId, type: 'thinking', name: '思考', content: '', startedAt: Date.now() },
                ]
                setLiveTrace(liveTraceRef.current)
                break
              }

              case 'thinking_delta': {
                const delta = (evt.delta as string) ?? ''
                const lastIdx = findLastIdx(liveTraceRef.current, e => e.type === 'thinking')
                if (lastIdx >= 0) {
                  const updated = liveTraceRef.current.map((e, i) =>
                    i === lastIdx ? { ...e, content: (e.content ?? '') + delta } : e
                  )
                  liveTraceRef.current = updated
                  setLiveTrace(updated)
                }
                break
              }

              case 'thinking_end': {
                const lastIdx = findLastIdx(liveTraceRef.current, e => e.type === 'thinking')
                if (lastIdx >= 0) {
                  const updated = liveTraceRef.current.map((e, i) =>
                    i === lastIdx ? { ...e, endedAt: Date.now() } : e
                  )
                  liveTraceRef.current = updated
                  setLiveTrace(updated)
                }
                break
              }

              case 'tool_start': {
                const toolName = (evt.toolName as string) ?? 'tool'
                // 一段文字後仍繼續呼叫工具，代表它是公開進度而非 final。
                if (streamText.trim()) {
                  liveTraceRef.current = liveTraceRef.current.map(event =>
                    event.type === 'final'
                      ? { ...event, type: 'commentary' as const, name: '進度' }
                      : event
                  )
                  streamText = ''
                  setStreamContent('')
                }
                // 後端送 evt.args（不是 evt.input）
                const toolArgs = (evt.args ?? evt.input) as Record<string, unknown> | undefined
                const delegateName = delegationDisplayName(toolName, toolArgs)
                const newEvt: TraceEvent = {
                  id: String(evt.toolCallId ?? `${evt.runId ?? activeSession.id}:tool:${Date.now()}`),
                  type: delegateName ? 'delegate' : 'toolCall',
                  name: delegateName ?? toolName,
                  input: toolArgs,
                  toolCallId: evt.toolCallId as string | undefined,
                  startedAt: Date.now(),
                }
                liveTraceRef.current = [...liveTraceRef.current, newEvt]
                setLiveTrace(liveTraceRef.current)
                break
              }

              case 'tool_end': {
                const toolCallId = String(evt.toolCallId ?? '')
                const callIndex = findLastIdx(
                  liveTraceRef.current,
                  event => event.toolCallId === toolCallId
                    && (event.type === 'toolCall' || event.type === 'delegate'),
                )
                const resultBlocks = Array.isArray(evt.result) ? evt.result as Array<Record<string, unknown>> : []
                const resultText = resultBlocks
                  .filter(block => block.type === 'text')
                  .map(block => String(block.text ?? ''))
                  .join('')
                const toolName = String(
                  callIndex >= 0
                    ? liveTraceRef.current[callIndex].name
                    : (evt.toolName ?? 'tool'),
                )
                const ended = liveTraceRef.current.map((event, index) =>
                  index === callIndex ? { ...event, endedAt: Date.now() } : event
                )
                liveTraceRef.current = [
                  ...ended,
                  {
                    id: `${toolCallId || evt.runId || activeSession.id}:result:${Date.now()}`,
                    type: 'toolResult',
                    name: toolName,
                    toolCallId,
                    content: resultText,
                    isError: evt.isError === true,
                    startedAt: Date.now(),
                    endedAt: Date.now(),
                  },
                ]
                setLiveTrace(liveTraceRef.current)
                break
              }

              // 子代理人即時進度：取代（非附加）最近一個未完成的 delegate 追蹤項
              // 注意：後端 delegate.ts 已傳最後 400 字元預覽（非完整累積），
              // 前端也改為 REPLACE 語意，避免雙重累積造成頁面 DOM 爆炸無法滾動
              case 'tool_progress': {
                const progressText = (evt.text as string) ?? ''
                if (!progressText.trim()) break
                const progressCallId = typeof evt.toolCallId === 'string' ? evt.toolCallId : undefined
                const lastDelegate = findLastIdx(liveTraceRef.current,
                  e => e.type === 'delegate' && !e.endedAt
                    && (!progressCallId || e.toolCallId === progressCallId))
                if (lastDelegate >= 0) {
                  const updated = liveTraceRef.current.map((e, i) =>
                    i === lastDelegate
                      ? { ...e, content: progressText }  // REPLACE，非 append
                      : e
                  )
                  liveTraceRef.current = updated
                  setLiveTrace(updated)
                }
                break
              }

              case 'compaction_start': {
                const newEvt: TraceEvent = {
                  id: `${evt.runId ?? activeSession.id}:compaction:${Date.now()}`,
                  type: 'compaction',
                  name: '壓縮對話',
                  startedAt: Date.now(),
                }
                liveTraceRef.current = [...liveTraceRef.current, newEvt]
                setLiveTrace(liveTraceRef.current)
                break
              }

              case 'compaction_end': {
                const tokensAfter = (evt as any).tokensAfter as number | undefined
                const errorMessage = (evt as any).errorMessage as string | undefined
                const lastCmp = findLastIdx(liveTraceRef.current, e => e.type === 'compaction')
                if (lastCmp >= 0) {
                  const updated = liveTraceRef.current.map((e, i) =>
                    i === lastCmp ? {
                      ...e,
                      endedAt: Date.now(),
                      content: errorMessage || ((evt.summary as string) ?? ''),
                      tokensBefore: (evt.tokensBefore as number) ?? 0,
                      tokensAfter,  // 壓縮後立即可顯示
                      isError: Boolean(errorMessage),
                    } : e
                  )
                  liveTraceRef.current = updated
                  setLiveTrace(updated)
                  pendingCompactionIdxRef.current = null // 已填入，不需等 done
                }
                if (errorMessage) {
                  setStreamError(`上下文重整失敗：${errorMessage}`)
                } else {
                  // 壓縮後立即更新進度條（tokensAfter 直接來自 event，不需再打 stats API）
                  if (tokensAfter !== undefined) setLastInputTokens(tokensAfter)
                  // 壓縮完成後刷新訊息（歷史已更新）
                  api.piMessages(activeSession.id, activeSession.agentId ?? undefined)
                    .then(msgs => { if (msgs.length > 0) setMessages(msgs) })
                    .catch(() => {})
                }
                break
              }

              case 'model_retry': {
                const attempt = Number(evt.attempt ?? 0)
                const maxAttempts = Number(evt.maxAttempts ?? 0)
                const delaySec = Math.max(0, Math.round(Number(evt.delayMs ?? 0) / 1000))
                const newEvt: TraceEvent = {
                  id: `${evt.runId ?? activeSession.id}:retry:${attempt}:${Date.now()}`,
                  type: 'retry',
                  name: maxAttempts > 0 ? `模型重試 ${attempt}/${maxAttempts}` : '模型重試',
                  content: `${(evt.message as string) || '模型回應失敗'}\n${delaySec} 秒後重試`,
                  startedAt: Date.now(),
                }
                liveTraceRef.current = [...liveTraceRef.current, newEvt]
                setLiveTrace(liveTraceRef.current)
                break
              }

              case 'model_retry_end': {
                const lastRetry = findLastIdx(liveTraceRef.current, e => e.type === 'retry' && !e.endedAt)
                if (lastRetry >= 0) {
                  const failed = evt.success === false
                  const updated = liveTraceRef.current.map((e, i) =>
                    i === lastRetry ? {
                      ...e,
                      endedAt: Date.now(),
                      isError: failed,
                      content: failed ? ((evt.finalError as string) || e.content) : e.content,
                    } : e
                  )
                  liveTraceRef.current = updated
                  setLiveTrace(updated)
                }
                break
              }

              case 'done': {
                // 捕捉本輪 token 用量
                const usage = evt.usage as { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; totalCostUsd?: number } | undefined
                // contextInputTokens：最後一筆 assistant 的實際 context fill（非累計）
                const ctxTokens = (evt as any).contextInputTokens as number | undefined
                // contextWindow：雲端模型可能在 done 事件才知道（agents 清單未設定時補上）
                const ctxWindowFromEvent = (evt as any).contextWindow as number | undefined
                // truncated：stopReason="length"；可能是輸出上限或可用 context 不足。
                const wasTruncated = (evt as any).truncated === true
                const contextBudget = (evt as any).contextBudget as { reservedTokens?: number } | undefined
                const taskBudget = (evt as any).taskBudget as typeof lastTaskBudget
                if (contextBudget?.reservedTokens !== undefined) setReservedContextTokens(contextBudget.reservedTokens)
                if (taskBudget) setLastTaskBudget(taskBudget)
                if (ctxWindowFromEvent) {
                  setContextWindowForAgent(prev => prev ?? ctxWindowFromEvent)
                }
                if (usage) {
                  pendingUsageRef.current = {
                    // 使用 contextInputTokens（實際 context fill），而非 sumUsage 的累計值
                    // 這樣訊息上顯示的 token 數才與進度條一致
                    inputTokens: ctxTokens ?? usage.inputTokens ?? 0,
                    outputTokens: usage.outputTokens ?? 0,
                    cacheReadTokens: usage.cacheReadTokens ?? 0,
                    totalCostUsd: usage.totalCostUsd ?? 0,
                  }
                  // 更新 context bar：優先用 contextInputTokens（實際 context fill），
                  // 否則 fallback 到 inputTokens（舊版 runner 相容）
                  if (ctxTokens) setLastInputTokens(ctxTokens)
                  else if (usage.inputTokens) setLastInputTokens(usage.inputTokens)
                  // 若剛完成壓縮，補填 tokensAfter（使用 contextInputTokens 才準確）
                  const cmpIdx = pendingCompactionIdxRef.current
                  const afterTokens = ctxTokens ?? usage.inputTokens
                  if (cmpIdx !== null && afterTokens) {
                    const updated = liveTraceRef.current.map((e, i) =>
                      i === cmpIdx ? { ...e, tokensAfter: afterTokens } : e
                    )
                    liveTraceRef.current = updated
                    pendingCompactionIdxRef.current = null
                  }
                }
                setStreamContent('')
                setSending(false)
                const newMsgs = await api.piMessages(activeSession.id, activeSession.agentId ?? undefined).catch(() => [] as ChatMessage[])
                if (newMsgs.length > 0) setMessages(newMsgs)
                const lastAiMsg = [...newMsgs].reverse().find(m => m.role === 'assistant')
                if (lastAiMsg) {
                  if (pendingUsageRef.current) {
                    const u = pendingUsageRef.current
                    setMessageUsages(prev => new Map(prev).set(lastAiMsg.id, u))
                    pendingUsageRef.current = null
                  }
                }
                liveTraceRef.current = []
                setLiveTrace([])
                await refreshSessionStats(activeSession, true).catch(() => {})
                // finish_reason=length 可能是輸出上限，也可能是可用 context 不足。
                if (wasTruncated) {
                  setStreamError('⚠️ 回應達到模型輸出長度上限，或可用 Context 不足。若 Context 接近門檻，系統會在下一輪自動壓縮；你也可以要求接續回答。')
                }
                // AI 回應完畢：刷新工作區檔案 + 會話清單（更新 turnCount / tokenUsage）
                api.piFiles().then(files => { setFileList(files); setWorkspaceFiles(files.map(f => ({ name: f.originalName, relativePath: f.relativePath ?? f.originalName, size: f.sizeBytes, modifiedAt: f.uploadedAt }))) }).catch(() => {})
                loadSessions(selectedAgentId || undefined)
                return
              }

              case 'error':
                setStreamContent('')
                liveTraceRef.current = []
                setLiveTrace([])
                setStreamError((evt.message as string) ?? '串流發生錯誤')
                {
                  const state = await inspectRun(activeSession.id, runId, activeSession.agentId ?? undefined)
                  if (activeRunRef.current === runId) setStreamError(`${evt.message ?? '串流發生錯誤'}\n${state}`)
                }
                setSending(false)
                return
            }
          } catch (error) { throw new Error(`Invalid agent stream: ${String(error)}`) }
        }
      }
      const state = await inspectRun(activeSession.id, runId, activeSession.agentId ?? undefined)
      if (activeRunRef.current === runId) setStreamError(`串流在收到完成結果前中斷。\n${state}`)
      setStreamContent('')
      liveTraceRef.current = []
      setLiveTrace([])
      api.piMessages(activeSession.id, activeSession.agentId ?? undefined)
        .then(msgs => { if (msgs.length > 0) setMessages(msgs) })
        .catch(() => {})
    } catch (err) {
      abort.abort()
      if ((err as Error).name !== 'AbortError') {
        const state = await inspectRun(activeSession.id, runId, activeSession.agentId ?? undefined)
        if (activeRunRef.current === runId) setStreamError(`連線中斷。\n${state}`)
        setStreamContent('')
      }
    } finally {
      watchdog?.dispose()
      if (activeRunRef.current === runId) {
        activeRunRef.current = null
        setSending(false)
      }
    }
  }

  const handleAbort = async () => {
    const previous = lastRunRef.current
    const runId = activeRunRef.current ?? (previous?.sessionId === activeSession?.id ? previous?.runId : undefined)
    if (!activeSession || !runId) return
    const token = getStorage(STORAGE_KEYS.memberToken) || getStorage(STORAGE_KEYS.apiKey, 'dev-key')
    let stopMessage = '已要求停止，但未能確認工作已結束；請稍後確認執行狀態。'
    try {
      const budgets = previous?.runId === runId && previous.budgets ? previous.budgets : (await api.piRuntimePolicy()).client
      const response = await fetch('/api/orchestration/api/messages/abort', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({
          sessionId: activeSession.id,
          agentId: selectedAgentId || undefined,
          reason: 'user_abort',
          runId,
        }),
        signal: AbortSignal.timeout(budgets.abortTimeoutMs),
      })
      if (response.status === 200) {
        const result = await response.json() as { stopped?: boolean }
        if (result.stopped === true) stopMessage = '已確認停止目前處理'
      }
    } catch (error) {
      console.warn('Run cancellation could not be confirmed', error)
    } finally {
      if (stopMessage !== '已確認停止目前處理') {
        stopMessage = await inspectRun(activeSession.id, runId, activeSession.agentId ?? undefined)
      }
      if (activeRunRef.current === runId || (!activeRunRef.current && lastRunRef.current?.runId === runId)) {
        abortRef.current?.abort()
        abortRef.current = null
        activeRunRef.current = null
        setSending(false)
        setStreamContent('')
        liveTraceRef.current = []
        setLiveTrace([])
        setStreamError(stopMessage)
      }
    }
  }

  const handleCompact = async (customInstructions?: string) => {
    if (!activeSession || sending || compacting) return
    setCompacting(true)
    setStreamError(null)

    liveTraceRef.current = []
    setLiveTrace([])

    abortRef.current?.abort()
    const abort = new AbortController()
    abortRef.current = abort
    const runId = crypto.randomUUID()
    activeRunRef.current = runId
    lastRunRef.current = { runId, sessionId: activeSession.id, agentId: selectedAgentId || undefined }
    let watchdog: ReturnType<typeof watchExecutionStream> | undefined
    let terminal = false
    try {
      const { client } = await api.piRuntimePolicy(abort.signal)
      if (lastRunRef.current?.runId === runId) lastRunRef.current.budgets = client
      watchdog = watchExecutionStream(abort, client.controlTimeoutMs)
      const res = await api.piCompact(activeSession.id, runId, selectedAgentId || undefined, customInstructions, abort.signal)
      if (!res.ok) throw new Error(await res.text())
      if (!res.body) throw new Error('Missing compaction response')

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        watchdog.reset()
        buf += decoder.decode(value, { stream: true })
        const lines = buf.split('\n')
        buf = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue
          {
            const evt = JSON.parse(line.slice(6)) as Record<string, unknown>
            if (evt.type === 'session_start' && evt.client && lastRunRef.current?.runId === runId) {
              lastRunRef.current.budgets = parseExecutionBudgets(evt.client)
              watchdog.dispose()
              watchdog = watchExecutionStream(abort, lastRunRef.current.budgets.controlTimeoutMs)
            } else if (evt.type === 'done') {
              terminal = true
            } else if (evt.type === 'compaction_start') {
              liveTraceRef.current = [...liveTraceRef.current, {
                id: `${activeSession.id}:compaction:${Date.now()}`,
                type: 'compaction' as const,
                name: '壓縮對話',
                startedAt: Date.now(),
              }]
              setLiveTrace(liveTraceRef.current)
            } else if (evt.type === 'compaction_end') {
              const errorMsg = evt.errorMessage as string | undefined
              const tokensAfter = evt.tokensAfter as number | undefined
              const lastCmp = findLastIdx(liveTraceRef.current, e => e.type === 'compaction')
              if (lastCmp >= 0) {
                const updated = liveTraceRef.current.map((e, i) => i === lastCmp
                  ? {
                      ...e,
                      endedAt: Date.now(),
                      content: errorMsg || ((evt.summary as string) ?? ''),
                      tokensBefore: (evt.tokensBefore as number) ?? 0,
                      tokensAfter,
                      isError: Boolean(errorMsg),
                    }
                  : e
                )
                liveTraceRef.current = updated
                setLiveTrace(updated)
              }
              if (errorMsg) {
                if (errorMsg.includes('Already compacted') || errorMsg.includes('Nothing to compact')) {
                  setStreamError('對話已是壓縮後狀態，無需再次壓縮')
                } else {
                  setStreamError(`壓縮失敗：${errorMsg}`)
                }
              } else {
                // 壓縮成功：立即更新進度條 + 刷新訊息
                if (tokensAfter !== undefined) setLastInputTokens(tokensAfter)
                api.piMessages(activeSession.id, activeSession.agentId ?? undefined)
                  .then(msgs => { if (msgs.length > 0) setMessages(msgs) }).catch(() => {})
                refreshSessionStats(activeSession, true).catch(() => {})
              }
            } else if (evt.type === 'error') {
              terminal = true
              setStreamError((evt.message as string) ?? '壓縮失敗')
            }
          }
        }
      }
      if (!terminal) throw new Error('Compaction stream ended before completion')
    } catch (err) {
      abort.abort()
      if ((err as Error).name !== 'AbortError') {
        const state = await inspectRun(activeSession.id, runId, selectedAgentId || undefined)
        setStreamError(`壓縮未確認完成：${String(err)}\n${state}`)
      }
    } finally {
      watchdog?.dispose()
      if (activeRunRef.current === runId) activeRunRef.current = null
      setCompacting(false)
      // 短暫保留 trace 讓使用者看到結果，3 秒後清除
      setTimeout(() => { liveTraceRef.current = []; setLiveTrace([]) }, 3000)
    }
  }

  const handleNewSession = async () => {
    const agentId = selectedAgentId || agents[0]?.id || 'default'
    try {
      const s = await api.piSessionCreate(agentId)
      const newItem: SessionListItem = { id: s.id, createdAt: s.createdAt, isCurrent: true, agentId }
      setSessions(prev => [newItem, ...prev])
      setActiveSession(newItem)
      setMessages([])
      setStreamContent('')
    } catch (err: any) {
      const msg: string = err?.message ?? ''
      const friendly = msg.includes('ECONNREFUSED') || msg.includes('unreachable') || msg.includes('502')
        ? `代理人容器無法連線，請確認「${agentId}」服務是否已啟動（${msg}）`
        : `建立會話失敗：${msg || '未知錯誤'}`
      setStreamError(friendly)
    }
  }

  const handleOpenParentSession = async () => {
    const child = activeSession
    if (!child?.parentSessionId || !child.parentAgentId || child.parentSessionId === child.id) return
    try {
      const list = await api.piSessions(child.parentAgentId)
      const parent = list.find(s => s.id === child.parentSessionId && s.agentId === child.parentAgentId)
      if (!parent) {
        setStreamError('找不到此委派工作的父對話。')
        return
      }
      setSelectedAgentId(child.parentAgentId)
      setStorage(STORAGE_KEYS.chatSessionId, parent.id)
      setSessions(list)
      setActiveSession(parent)
      setMessages([])
      setShowSidebar(false)
    } catch (err) {
      setStreamError(`無法載入父對話：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const handleDeleteSession = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation()
    if (sessions.find(s => s.id === id)?.readOnly) return
    try {
      const result = await api.piSessionDelete(id)
      // Accepted but a target has not confirmed yet: the session is already closed and cleanup is retried server-side.
      if (result?.status === 'deleting') setStreamError('刪除已受理：對話已關閉，部分節點清理尚未確認，系統會持續重試；不支援刪除的目標需由管理者處理。')
    } catch (error) {
      setStreamError(`刪除尚未完成，已保留對話供重試：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    setSessions(prev => prev.filter(s => s.id !== id))
    if (activeSession?.id === id) {
      const remaining = sessions.filter(s => s.id !== id)
      setActiveSession(remaining[0] ?? null)
      setMessages([])
    }
  }

  const handleAnalyzeSession = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation()
    setAnalyzingId(id)
    setAnalyzeProgress([])
    try {
      for await (const event of api.piSessionAnalyzeStream(id)) {
        if (event.type === 'progress') {
          setAnalyzeProgress(prev => [...prev, event.message])
        } else if (event.type === 'result') {
          setInsightModal(event.data)
          break
        } else if (event.type === 'error') {
          alert(`分析失敗：${event.message}`)
          break
        }
      }
    } catch (err: any) {
      alert(`分析失敗：${err.message}`)
    } finally {
      setAnalyzingId(null)
      setAnalyzeProgress([])
    }
  }

  const displayName = member?.display_name ?? member?.username ?? 'User'
  const currentAgent = agents.find(a => a.id === selectedAgentId)

  return (
    <div
      className="flex h-screen overflow-hidden"
      onClick={() => setShowAgentPicker(false)}
    >
      {/* Mobile backdrop — closes sidebar on tap-outside */}
      {showSidebar && (
        <div
          className="md:hidden fixed inset-0 z-10 bg-black/40"
          onClick={() => setShowSidebar(false)}
        />
      )}
      <aside
        className={clsx(
          'border-r border-th-border bg-th-surface flex flex-col transition-all duration-200 flex-shrink-0',
          // Desktop: in-flow, pushes content
          showSidebar ? 'md:w-64' : 'md:w-0 md:overflow-hidden',
          // Mobile: overlay (fixed, z-20 above backdrop z-10)
          'fixed inset-y-0 left-0 md:relative md:inset-auto z-20',
          showSidebar ? 'w-72 shadow-xl md:shadow-none' : 'w-0 overflow-hidden',
        )}
        onClick={e => e.stopPropagation()}
      >
        <div className="px-3 pt-3 pb-2.5 border-b border-th-border mt-12 md:mt-0">
          <p className="text-[10px] font-semibold text-th-text-3 uppercase tracking-wider mb-1.5">代理人</p>
          <div className="relative">
            <button
              onClick={() => setShowAgentPicker(v => !v)}
              className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg border border-th-border hover:bg-th-hover bg-th-bg text-sm text-th-text transition-colors"
            >
              <Bot size={14} className="text-th-primary flex-shrink-0" strokeWidth={1.8} />
              <span className="flex-1 text-left truncate text-sm">
                {currentAgent?.name ?? (agents.length === 0 ? '載入中…' : '選擇代理人')}
              </span>
              <ChevronDown size={13} className={clsx('text-th-text-3 transition-transform flex-shrink-0', showAgentPicker && 'rotate-180')} />
            </button>
            {showAgentPicker && agents.length > 0 && (
              <div className="absolute top-full left-0 right-0 mt-1 bg-th-surface border border-th-border rounded-xl shadow-elevation-1 z-20 overflow-hidden">
                {agents.map(a => (
                  <button
                    key={a.id}
                    onClick={() => {
                      setSelectedAgentId(a.id)
                      setContextWindowForAgent(a.contextWindow ?? null)
                      setLastInputTokens(null)
                      setShowAgentPicker(false)
                      setActiveSession(null)
                      setMessages([])
                      setPendingFiles([])  // 切換代理人時清空待發送附件（舊 session 的 fileId 在新 session 無效）
                      api.piAgentPrompts(a.id).then(setPromptTemplates).catch(() => {})
                      api.piAgentSkills(a.id).then(setSkillTemplates).catch(() => {})
                      if (window.innerWidth < 768) setShowSidebar(false)
                    }}
                    className={clsx(
                      'w-full text-left px-3 py-2.5 hover:bg-th-hover transition-colors',
                      a.id === selectedAgentId ? 'bg-th-primary-soft' : '',
                    )}
                  >
                    <p className={clsx('text-xs font-semibold truncate', a.id === selectedAgentId ? 'text-th-primary' : 'text-th-text')}>{a.name}</p>
                    {a.description && <p className="text-[11px] text-th-text-3 truncate mt-0.5">{a.description}</p>}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between px-3 py-2.5 border-b border-th-border">
          <span className="text-xs font-semibold text-th-text">會話記錄</span>
          <button onClick={handleNewSession} className="p-1.5 rounded-lg hover:bg-th-hover text-th-text-3 hover:text-th-primary transition-colors" title="新建會話">
            <Plus size={15} strokeWidth={1.8} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto py-1.5">
          {loadingSessions && <div className="px-4 py-3 text-xs text-th-text-3 animate-pulse">載入中…</div>}
          {!loadingSessions && sessions.length === 0 && (
            <div className="px-4 py-3 text-xs text-th-text-3 text-center">
              <p>無會話</p>
              <button onClick={handleNewSession} className="mt-2 text-th-primary hover:underline text-xs">建立新會話</button>
            </div>
          )}
          {sessions.map(s => (
            <div
              key={`${s.id}:${s.agentId ?? ''}`}
              role="button"
              tabIndex={0}
              onClick={() => { setActiveSession(s); if (window.innerWidth < 768) setShowSidebar(false) }}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { setActiveSession(s); if (window.innerWidth < 768) setShowSidebar(false) } }}
              className={clsx(
                'group w-full text-left px-3 py-2.5 flex items-start gap-2 hover:bg-th-hover transition-colors cursor-pointer',
                activeSession?.id === s.id ? 'bg-th-primary-soft border-r-2 border-th-primary' : '',
              )}
            >
              <MessageSquare size={14} className={clsx('mt-0.5 flex-shrink-0', activeSession?.id === s.id ? 'text-th-primary' : 'text-th-text-3')} strokeWidth={1.8} />
              <div className="flex-1 min-w-0">
                <p className={clsx('text-xs font-medium truncate', activeSession?.id === s.id ? 'text-th-primary' : 'text-th-text')}>
                  {s.firstPrompt ?? s.id.slice(0, 8)}
                </p>
                {s.readOnly && <p className="text-[10px] text-amber-500 mt-0.5">委派工作（唯讀）</p>}
                <p className="text-[11px] text-th-text-3 mt-0.5">{new Date(s.createdAt).toLocaleDateString('zh-TW')}</p>
                {s.tokenUsage && s.tokenUsage.totalCostUsd > 0 && (
                  <p className="text-[10px] text-th-text-3/70 mt-0.5 tabular-nums">
                    {((s.tokenUsage.inputTokens + s.tokenUsage.outputTokens) / 1000).toFixed(1)}k tokens · ${s.tokenUsage.totalCostUsd.toFixed(4)}
                  </p>
                )}
              </div>
              <button
                onClick={(e) => handleAnalyzeSession(s.id, e)}
                disabled={analyzingId === s.id}
                className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-th-primary/20 text-th-text-3 hover:text-th-primary transition-all flex-shrink-0"
                title="AI 分析此對話"
              >
                {analyzingId === s.id
                  ? <Loader2 size={12} className="animate-spin" />
                  : <Sparkles size={12} />
                }
              </button>
              {!s.readOnly && (
                <button
                  onClick={(e) => handleDeleteSession(s.id, e)}
                  className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-red-500/20 text-th-text-3 hover:text-red-500 transition-all flex-shrink-0"
                >
                  <Trash2 size={12} />
                </button>
              )}
            </div>
          ))}
        </div>

        {/* ── 上傳檔案（送給 AI 參考）──────────────────────── */}
        <div className="border-t border-th-border">
          <div className="flex items-center justify-between px-3 py-2 border-b border-th-border">
            <span className="text-xs font-semibold text-th-text">本輪附件</span>
            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading}
              className="p-1 rounded-lg hover:bg-th-hover text-th-text-3 hover:text-th-primary transition-colors"
              title="上傳檔案給 AI 參考"
            >
              {uploading ? <Loader2 size={13} className="animate-spin" /> : <Paperclip size={13} strokeWidth={1.8} />}
            </button>
          </div>
          <div className="max-h-32 overflow-y-auto py-1">
            {pendingFiles.length === 0 && (
              <p className="px-3 py-2 text-[11px] text-th-text-3">上傳檔案，或從下方使用者檔案選取</p>
            )}
            {pendingFiles.map(f => (
              <div key={f.fileId} className="group flex items-center gap-1.5 px-3 py-1.5 hover:bg-th-hover transition-colors">
                <FileText size={12} className="flex-shrink-0 text-th-text-3" />
                <span className="flex-1 text-[11px] text-th-text truncate min-w-0">{f.originalName}</span>
                <button
                  onClick={() => downloadWithAuth(api.piFileDownloadUrl(f.fileId), f.originalName)}
                  className="opacity-0 group-hover:opacity-100 p-0.5 rounded text-th-text-3 hover:text-th-primary transition-all flex-shrink-0"
                  title="下載"
                >
                  <Download size={11} />
                </button>
                <button
                  onClick={async () => {
                    setPendingFiles(prev => prev.filter(x => x.fileId !== f.fileId))
                  }}
                  className="opacity-0 group-hover:opacity-100 p-0.5 rounded text-th-text-3 hover:text-red-500 transition-all flex-shrink-0"
                  title="刪除"
                >
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
        </div>

        {/* ── 工作區檔案（AI 產出，可下載）────────────────── */}
        <div className="border-t border-th-border">
          <div className="flex items-center justify-between px-3 py-2 border-b border-th-border">
            <span className="text-xs font-semibold text-th-text">使用者檔案</span>
            <button
              onClick={() => api.piFiles().then(files => { setFileList(files); setWorkspaceFiles(files.map(f => ({ name: f.originalName, relativePath: f.relativePath ?? f.originalName, size: f.sizeBytes, modifiedAt: f.uploadedAt }))) }).catch(() => {})}
              className="p-1 rounded-lg hover:bg-th-hover text-th-text-3 hover:text-th-primary transition-colors"
              title="重新整理"
            >
              <Loader2 size={13} strokeWidth={1.8} className={workspaceFiles === null ? 'animate-spin' : ''} />
            </button>
          </div>
          <div className="max-h-48 overflow-y-auto py-1">
            {(!workspaceFiles || workspaceFiles.length === 0) && (
              <p className="px-3 py-2 text-[11px] text-th-text-3">
                {workspaceFiles === null ? '載入中…' : '尚無檔案'}
              </p>
            )}
            {workspaceFiles && workspaceFiles.length > 0 && (
              <WorkspaceFileTree
                files={workspaceFiles}
                sessionId={activeSession?.id ?? ''}
                agentId={activeSession?.agentId ?? ''}
                onSelect={relativePath => { const file = fileList.find(f => (f.relativePath ?? f.originalName) === relativePath); if (file) setPendingFiles(prev => prev.some(f => f.fileId === file.fileId) ? prev : [...prev, file]) }}
                onDelete={(deletedPath, isDir) => {
                  const keep = (relative: string) => relative !== deletedPath && !(isDir && relative.startsWith(deletedPath + '/'))
                  setWorkspaceFiles(prev => prev ? prev.filter(x => keep(x.relativePath)) : prev)
                  setFileList(prev => prev.filter(x => keep(x.relativePath ?? x.originalName)))
                  setPendingFiles(prev => prev.filter(x => keep(x.relativePath ?? x.originalName)))
                }}
                onError={msg => setStreamError(msg)}
              />
            )}
          </div>
        </div>
      </aside>

      <div className="flex-1 flex flex-col min-w-0 bg-th-bg">
        <div className="flex items-center gap-2 px-3 h-12 border-b border-th-border bg-th-surface flex-shrink-0 mt-12 md:mt-0">
          {/* Sidebar toggle */}
          <button
            onClick={() => setShowSidebar(v => !v)}
            className="p-1.5 rounded-lg hover:bg-th-hover text-th-text-3 hover:text-th-text transition-colors flex-shrink-0"
          >
            <ChevronLeft size={16} strokeWidth={1.8} className={clsx('transition-transform', !showSidebar && 'rotate-180')} />
          </button>

          {/* Session title */}
          <span className="text-sm font-medium text-th-text truncate flex-1 min-w-0">
            {activeSession ? (activeSession.firstPrompt?.slice(0, 40) ?? activeSession.id.slice(0, 8)) : '選擇或建立會話'}
          </span>

          {/* Agent chip — click to open sidebar on mobile */}
          {agents.length > 0 && (
            <button
              onClick={() => setShowSidebar(true)}
              className="flex items-center gap-1 text-[11px] text-th-text-3 hover:text-th-primary bg-th-subtle hover:bg-th-primary/10 px-2 py-0.5 rounded-full border border-th-border flex-shrink-0 transition-colors"
              title="切換代理人"
            >
              <Bot size={11} strokeWidth={1.8} />
              <span>{currentAgent?.name ?? '…'}</span>
              <ChevronDown size={10} className="opacity-60" />
            </button>
          )}

          {/* Compact button */}
          <button
            onClick={() => handleCompact()}
            disabled={!activeSession || activeSession.readOnly || sending || compacting}
            title="手動壓縮對話 Context（節省 token）"
            className="p-1.5 rounded-lg hover:bg-th-hover text-th-text-3 hover:text-teal-500 disabled:opacity-40 disabled:cursor-not-allowed transition-colors flex-shrink-0"
          >
            {compacting
              ? <Loader2 size={15} className="animate-spin text-teal-500" />
              : <DatabaseZap size={15} strokeWidth={1.8} />}
          </button>

          {/* Scheduler */}
          {canSchedule && (
            <button
              onClick={() => setShowScheduler(v => !v)}
              title="任務排程"
              className={clsx(
                'p-1.5 rounded-lg transition-colors flex-shrink-0',
                showScheduler
                  ? 'bg-blue-600/20 text-blue-400'
                  : 'hover:bg-th-hover text-th-text-3 hover:text-blue-400',
              )}
            >
              <CalendarClock size={15} strokeWidth={1.8} />
            </button>
          )}

          {/* New session shortcut */}
          <button
            onClick={handleNewSession}
            className="p-1.5 rounded-lg hover:bg-th-hover text-th-text-3 hover:text-th-primary transition-colors flex-shrink-0"
            title="新建會話"
          >
            <Plus size={15} strokeWidth={1.8} />
          </button>
        </div>

        {activeSession?.readOnly && (
          <div className="flex items-center justify-between gap-3 px-4 py-2 border-b border-amber-500/30 bg-amber-500/10 text-xs text-th-text">
            <span>這是唯讀的委派工作紀錄；如需繼續，請回到父對話。</span>
            {activeSession.parentSessionId
              && activeSession.parentSessionId !== activeSession.id
              && activeSession.parentAgentId && (
                <button
                  onClick={handleOpenParentSession}
                  className="text-th-primary hover:underline flex-shrink-0"
                >
                  開啟父對話
                </button>
              )}
          </div>
        )}

        <div
          ref={messageListRef}
          className="flex-1 overflow-y-auto bg-th-bg px-4 py-4 space-y-4"
          style={{ overflowAnchor: 'none' }}
          onScroll={handleMessageListScroll}
          onWheelCapture={event => {
            if (event.deltaY < 0) shouldAutoFollowRef.current = false
          }}
          onTouchStartCapture={event => {
            touchStartYRef.current = event.touches[0]?.clientY ?? null
          }}
          onTouchMoveCapture={event => {
            const currentY = event.touches[0]?.clientY
            if (
              currentY !== undefined
              && touchStartYRef.current !== null
              && currentY > touchStartYRef.current
            ) {
              shouldAutoFollowRef.current = false
            }
            if (currentY !== undefined) touchStartYRef.current = currentY
          }}
          onTouchEndCapture={() => {
            touchStartYRef.current = null
          }}
        >
          {loadingMessages && <div className="text-center text-th-text-3 text-sm animate-pulse">載入訊息…</div>}
          {!loadingMessages && !activeSession && (
            <div className="flex flex-col items-center justify-center h-full text-th-text-3">
              <MessageSquare size={40} strokeWidth={1.2} className="mb-3 opacity-40" />
              <p className="text-sm">選擇會話或建立新會話</p>
              <button onClick={handleNewSession} className="mt-3 px-4 py-2 rounded-lg bg-th-primary hover:bg-th-primary-2 text-white text-sm font-medium transition-colors">新建會話</button>
            </div>
          )}

          {/* 歷史資料直接來自目前 Agent 的 Pi JSONL，包含 thinking/toolCall/toolResult。 */}
          {messages.map(msg => (
            <MessageBubble
              key={msg.id}
              msg={msg}
              displayName={displayName}
              usage={messageUsages.get(msg.id)}
              sessionId={activeSession?.id ?? ''}
              agentId={activeSession?.agentId ?? ''}
            />
          ))}

          {/* 即時與歷史共用同一套 block renderer；尚未遇到工具時先暫視為 final。 */}
          {liveTrace.length > 0 && (
            <AgentExecutionBlocks
              events={liveTrace}
              isLive
              renderText={(text, context) => (
                <AssistantTextBubble
                  text={text}
                  presentation={context.presentation}
                  sessionId={activeSession?.id ?? ''}
                  agentId={activeSession?.agentId ?? ''}
                  streaming={context.presentation === 'final'}
                />
              )}
            />
          )}

          {/* 等待代理人回應（sending 中但尚無串流內容與 trace） */}
          {sending && !streamContent && liveTrace.length === 0 && (
            <div className="flex justify-start animate-fade-in">
              <div className="max-w-[82%] rounded-2xl rounded-tl-sm px-4 py-2.5 bg-th-surface border border-th-border-2 shadow-card-md">
                <p className="text-[11px] text-th-text-3 flex items-center gap-1.5">
                  <Loader2 size={11} className="animate-spin flex-shrink-0" />
                  {sendingElapsed < 5 ? '連線中…' : sendingElapsed < 15 ? `等待代理人回應… (${sendingElapsed}s)` : `代理人回應較慢 (${sendingElapsed}s)`}
                </p>
                {sendingElapsed >= 15 && (
                  <p className="text-[10px] text-amber-500 mt-1">
                    代理人可能正在啟動，請稍候或點擊 ⬛ 停止後重試
                  </p>
                )}
              </div>
            </div>
          )}

          {/* 錯誤提示 */}
          {streamError && (
            <div className="flex justify-start animate-fade-in">
              <div className="flex items-start gap-2 max-w-[80%] rounded-xl px-3 py-2.5 bg-red-500/10 border border-red-500/30 text-red-500 text-xs">
                <AlertCircle size={13} className="flex-shrink-0 mt-0.5" />
                <div>
                  <p className="font-medium">傳送失敗</p>
                  <p className="opacity-80 mt-0.5">{streamError}</p>
                </div>
                {activeSession && (
                  <button
                    onClick={handleAbort}
                    className="ml-auto inline-flex items-center gap-1 px-2 py-1 rounded-md bg-red-500/15 hover:bg-red-500/25 text-red-300 transition-colors flex-shrink-0"
                  >
                    <StopCircle size={12} />
                    停止
                  </button>
                )}
                <button onClick={() => setStreamError(null)} className="text-red-400 hover:text-red-300 flex-shrink-0">✕</button>
              </div>
            </div>
          )}
        </div>

        <div className="px-4 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] md:pb-3 border-t border-th-border bg-th-surface flex-shrink-0">
          {/* Context token 進度條 */}
          {contextWindowForAgent && lastInputTokens !== null && (() => {
            const pct = Math.min(100, (lastInputTokens / contextWindowForAgent) * 100)
            const reservedPct = Math.min(100, (reservedContextTokens / contextWindowForAgent) * 100)
            const color = pct >= 90 ? 'bg-red-500' : pct >= 75 ? 'bg-orange-400' : pct >= 55 ? 'bg-yellow-400' : 'bg-emerald-400'
            const textColor = pct >= 90 ? 'text-red-500' : pct >= 75 ? 'text-orange-400' : pct >= 55 ? 'text-yellow-500' : 'text-emerald-500'
            return (
              <div className="mb-2">
                <button
                  type="button"
                  className="flex w-full items-center gap-2 rounded-md px-1 py-0.5 text-left text-[10px] text-th-text-3 hover:bg-th-hover hover:text-th-text transition-colors"
                  aria-expanded={contextDetailsExpanded}
                  onClick={() => setContextDetailsExpanded(value => !value)}
                >
                  <span className="font-medium">Context 使用量</span>
                  <span className={`ml-auto tabular-nums font-mono ${textColor}`}>
                    {(lastInputTokens / 1000).toFixed(1)}k / {(contextWindowForAgent / 1000).toFixed(0)}k ({pct.toFixed(0)}%)
                  </span>
                  <ChevronDown
                    size={12}
                    className={clsx('flex-shrink-0 transition-transform', contextDetailsExpanded && 'rotate-180')}
                  />
                </button>
                {contextDetailsExpanded && (
                  <div className="mt-1.5 space-y-1.5 px-1">
                    <div className="relative h-1.5 rounded-full bg-th-border overflow-hidden">
                      <div className={`absolute inset-y-0 left-0 rounded-full transition-all duration-500 ${color}`} style={{ width: `${pct}%` }} />
                      {reservedPct > 0 && (
                        <div
                          className="absolute inset-y-0 right-0 border-l border-th-surface bg-[repeating-linear-gradient(135deg,rgba(148,163,184,.45)_0,rgba(148,163,184,.45)_2px,transparent_2px,transparent_5px)]"
                          style={{ width: `${reservedPct}%` }}
                          title={`保留回應 ${(reservedContextTokens / 1000).toFixed(1)}k tokens`}
                        />
                      )}
                    </div>
                    {reservedContextTokens > 0 && (
                      <div className="text-right text-[10px] text-th-text-3 tabular-nums">
                        斜線：保留回應 {(reservedContextTokens / 1000).toFixed(1)}k
                      </div>
                    )}
                    {activeContextActivity && (
                      <div className="flex flex-wrap gap-x-3 text-[10px] text-th-text-3 tabular-nums">
                        <span>
                          目前上下文：{activeContextActivity.messageCount} 訊息
                          {' · '}{activeContextActivity.toolCallCount} 工具
                          {activeContextActivity.toolErrorCount > 0 && ` · ${activeContextActivity.toolErrorCount} 失敗`}
                        </span>
                        <span className="text-th-text-3/70">
                          {activeContextActivity.assistantCount} AI 回應 · {activeContextActivity.toolResultCount} 工具結果
                        </span>
                      </div>
                    )}
                    {lastTaskBudget && (
                      <div className="flex flex-wrap gap-x-3 text-[10px] text-th-text-3 tabular-nums">
                        <span>上一輪：工具 {lastTaskBudget.toolCalls} / {lastTaskBudget.maxToolCalls}</span>
                        <span>回合 {lastTaskBudget.turns} / {lastTaskBudget.maxTurns}</span>
                        {(lastTaskBudget.toolErrors ?? 0) > 0 && (
                          <span className="text-red-400">工具失敗 {lastTaskBudget.toolErrors}</span>
                        )}
                        {lastTaskBudget.stopReason && (
                          <span className="text-orange-400">
                            已停止：{lastTaskBudget.stopReason}
                            <button
                              type="button"
                              className="ml-2 underline hover:text-orange-300"
                              onClick={() => setInput('確認繼續目前任務，請依現有對話、工具結果與委派狀態，從尚未完成處接續。')}
                            >
                              確認繼續
                            </button>
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })()}
          {/* Pending file chips */}
          {pendingFiles.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mb-2">
              {pendingFiles.map(f => (
                <span key={f.fileId} className="flex items-center gap-1 bg-th-subtle border border-th-border rounded-lg px-2 py-1 text-xs text-th-text-2">
                  <FileText size={12} className="text-th-primary flex-shrink-0" />
                  <span className="max-w-[120px] truncate">{f.originalName}</span>
                  <button
                    onClick={() => setPendingFiles(prev => prev.filter(p => p.fileId !== f.fileId))}
                    className="ml-0.5 text-th-text-3 hover:text-red-400 flex-shrink-0"
                  >
                    <X size={10} />
                  </button>
                </span>
              ))}
            </div>
          )}
          {/* Input row: paperclip outside | textarea+send inside */}
          <div className="flex items-stretch gap-2">
            {/* Hidden file input */}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={handleFileSelect}
            />
            {/* Paperclip button — outside the text box */}
            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={!activeSession || activeSession.readOnly || sending}
              title="附加檔案"
              className="h-[46px] w-[46px] flex-shrink-0 inline-flex items-center justify-center rounded-xl border border-th-border-2 bg-th-surface text-th-text-3 hover:text-th-primary hover:border-th-primary/50 hover:bg-th-primary/10 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              {uploading ? <Loader2 size={17} className="animate-spin text-th-primary" /> : <Paperclip size={17} />}
            </button>
            {/* Text area + send button */}
            <div className="relative flex-1 flex items-end gap-2 min-h-[46px] bg-white dark:bg-zinc-50 border border-th-border-2 rounded-xl px-3 py-2 focus-within:ring-2 focus-within:ring-th-primary/30 focus-within:border-th-primary transition-all">
              {/* Prompt / Skill autocomplete dropdown */}
              {showPromptMenu && (promptTemplates.length > 0 || skillTemplates.length > 0) && (
                <div className="absolute bottom-full left-0 right-0 mb-2 z-30 rounded-2xl overflow-hidden border border-th-border/70 bg-th-surface shadow-[0_-4px_24px_rgba(0,0,0,0.10),0_8px_32px_rgba(0,0,0,0.12)]">

                  {/* ── Header ─────────────────────────────────────── */}
                  <div className="flex items-center justify-between px-3 py-2 bg-gradient-to-r from-th-primary/8 to-transparent border-b border-th-primary/15">
                    <div className="flex items-center gap-2">
                      <span className="inline-flex items-center justify-center w-4 h-4 rounded text-[10px] font-bold bg-th-primary text-white select-none">/</span>
                      <span className="text-[11px] font-semibold text-th-text">指令選單</span>
                      {filteredPrompts.length > 0 && (
                        <span className="text-[10px] font-medium text-th-primary bg-th-primary/10 rounded-full px-1.5 py-0.5 tabular-nums leading-none">
                          {filteredPrompts.length}
                        </span>
                      )}
                    </div>
                    <button
                      onMouseDown={e => {
                        e.preventDefault()
                        setInput('')
                        setShowPromptMenu(false)
                        textareaRef.current?.focus()
                      }}
                      title="清除輸入並關閉"
                      className="flex items-center gap-1 text-[10px] text-th-text-3 hover:text-red-400 transition-colors px-1.5 py-0.5 rounded hover:bg-red-500/8"
                    >
                      <X size={10} />清除
                    </button>
                  </div>

                  {/* ── List ────────────────────────────────────────── */}
                  <div className="max-h-52 overflow-y-auto">
                    {filteredPrompts.length === 0 ? (
                      <div className="py-8 flex flex-col items-center gap-1.5 text-th-text-3 select-none">
                        <span className="text-2xl opacity-25 font-mono">/</span>
                        <span className="text-xs">找不到符合的指令</span>
                      </div>
                    ) : (
                      filteredPrompts.map((t, i) => {
                        const isSkill = t.source === 'skill'
                        return (
                          <button
                            key={t.name}
                            onMouseDown={e => {
                              e.preventDefault()
                              setSelectedCmd({ name: t.name, source: t.source })
                              setInput('')
                              setShowPromptMenu(false)
                              textareaRef.current?.focus()
                            }}
                            className={clsx(
                              'w-full flex items-center gap-2.5 px-3 py-2.5 text-left transition-all border-l-[3px]',
                              i === promptMenuIdx
                                ? isSkill
                                  ? 'border-l-indigo-500 bg-indigo-500/5'
                                  : 'border-l-blue-500 bg-blue-500/5'
                                : 'border-l-transparent hover:border-l-th-border hover:bg-th-hover',
                            )}
                          >
                            {/* Badge — pill */}
                            <span className={clsx(
                              'flex-shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono font-bold border transition-colors',
                              isSkill
                                ? i === promptMenuIdx
                                  ? 'bg-indigo-500/15 text-indigo-600 border-indigo-400/40'
                                  : 'bg-indigo-500/8 text-indigo-500/75 border-indigo-400/20'
                                : i === promptMenuIdx
                                  ? 'bg-blue-500/15 text-blue-600 border-blue-400/40'
                                  : 'bg-blue-500/8 text-blue-500/75 border-blue-400/20',
                            )}>
                              {isSkill ? <span>⚡</span> : <span className="opacity-60">/</span>}
                              {t.name}
                            </span>
                            {/* Meta */}
                            <div className="flex-1 min-w-0">
                              {t.argumentHint && (
                                <span className="text-[10px] font-medium text-amber-500 block leading-tight">{t.argumentHint}</span>
                              )}
                              {t.description && (
                                <span className="text-[10px] text-th-text-3 leading-snug line-clamp-1">{t.description}</span>
                              )}
                            </div>
                            {/* Enter hint */}
                            {i === promptMenuIdx && (
                              <kbd className={clsx(
                                'flex-shrink-0 text-[9px] border rounded-md px-1.5 py-0.5 leading-none font-sans',
                                isSkill
                                  ? 'bg-indigo-500/10 text-indigo-600 border-indigo-400/30'
                                  : 'bg-blue-500/10 text-blue-600 border-blue-400/30',
                              )}>↵</kbd>
                            )}
                          </button>
                        )
                      })
                    )}
                  </div>

                  {/* ── Footer ──────────────────────────────────────── */}
                  <div className="flex items-center justify-between px-3 py-1.5 border-t border-th-border/60 bg-th-surface/90 text-[10px] text-th-text-3 select-none">
                    <span className="flex items-center gap-1">
                      <kbd className="bg-th-border/80 rounded px-1 py-px">↑↓</kbd>導航
                    </span>
                    <span className="flex items-center gap-0.5">
                      <kbd className="bg-th-border/80 rounded px-1 py-px">Tab</kbd>
                      <span className="mx-0.5 opacity-50">/</span>
                      <kbd className="bg-th-border/80 rounded px-1 py-px">↵</kbd>選擇
                    </span>
                    <span className="flex items-center gap-1">
                      <kbd className="bg-th-border/80 rounded px-1 py-px">Esc</kbd>關閉
                    </span>
                  </div>

                </div>
              )}

              {/* ── Selected command chip */}
              {selectedCmd && (
                <div className={clsx(
                  'flex-shrink-0 self-center flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 rounded-full border text-[11px] font-mono font-semibold shadow-sm transition-all',
                  selectedCmd.source === 'skill'
                    ? 'bg-indigo-500/10 border-indigo-400/50 text-indigo-700'
                    : 'bg-blue-500/10 border-blue-400/50 text-blue-600',
                )}>
                  <span>{selectedCmd.source === 'skill' ? '⚡' : '/'}{selectedCmd.name}</span>
                  <button
                    onMouseDown={e => {
                      e.preventDefault()
                      setSelectedCmd(null)
                      setInput('')
                      textareaRef.current?.focus()
                    }}
                    className={clsx(
                      'w-4 h-4 flex items-center justify-center rounded-full transition-colors',
                      selectedCmd.source === 'skill'
                        ? 'hover:bg-indigo-500/20 text-indigo-400 hover:text-indigo-700'
                        : 'hover:bg-blue-500/20 text-blue-400 hover:text-blue-600',
                    )}
                    title="取消選取"
                  >
                    <X size={9} />
                  </button>
                </div>
              )}
              <textarea
                ref={textareaRef}
                rows={1}
                value={input}
                onChange={e => {
                  const val = e.target.value
                  setInput(val)
                  // chip 模式下不觸發 autocomplete
                  if (!selectedCmd && val.startsWith('/') && !val.includes(' ') && (promptTemplates.length > 0 || skillTemplates.length > 0)) {
                    setShowPromptMenu(true)
                    setPromptMenuIdx(0)
                  } else {
                    setShowPromptMenu(false)
                  }
                }}
                onKeyDown={e => {
                  if (showPromptMenu) {
                    if (e.key === 'ArrowDown') { e.preventDefault(); setPromptMenuIdx(i => Math.min(i + 1, filteredPrompts.length - 1)); return }
                    if (e.key === 'ArrowUp')   { e.preventDefault(); setPromptMenuIdx(i => Math.max(i - 1, 0)); return }
                    if (e.key === 'Tab' || e.key === 'Enter') {
                      if (filteredPrompts[promptMenuIdx]) {
                        e.preventDefault()
                        const t = filteredPrompts[promptMenuIdx]
                        setSelectedCmd({ name: t.name, source: t.source })
                        setInput('')
                        setShowPromptMenu(false)
                        return
                      }
                    }
                    if (e.key === 'Escape') { setShowPromptMenu(false); return }
                  }
                  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!sending) handleSend() }
                }}
                onBlur={() => setTimeout(() => setShowPromptMenu(false), 150)}
                placeholder={activeSession ? (selectedCmd ? '輸入參數（可空白）或 Enter 直接執行…' : '輸入訊息… 或 / 使用指令 (Enter 傳送)') : '請先選擇或建立會話'}
                disabled={!activeSession || sending}
                className="flex-1 bg-transparent text-th-text dark:text-gray-900 placeholder:text-th-text-3 dark:placeholder:text-gray-400 text-sm resize-none focus:outline-none max-h-32 overflow-y-auto leading-relaxed"
              />
              <button
                onClick={sending ? handleAbort : handleSend}
                disabled={activeSession?.readOnly || (sending ? !activeSession : ((!input.trim() && !selectedCmd && pendingFiles.length === 0) || !activeSession))}
                title={sending ? '停止目前處理' : '送出'}
                className={clsx(
                  'flex-shrink-0 p-1.5 rounded-lg text-white disabled:opacity-40 disabled:cursor-not-allowed transition-colors self-end',
                  sending ? 'bg-red-500 hover:bg-red-600' : 'bg-th-primary hover:bg-th-primary-2',
                )}
              >
                {sending ? <StopCircle size={16} /> : <Send size={16} />}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Scheduler Panel overlay */}
      {showScheduler && canSchedule && (
        <SchedulerPanel
          member={member}
          selectedAgentId={selectedAgentId}
          onClose={() => setShowScheduler(false)}
        />
      )}

      {/* Analysis Progress Overlay */}
      {analyzingId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="bg-th-surface border border-th-border rounded-2xl shadow-2xl w-full max-w-sm p-6">
            <div className="flex items-center gap-3 mb-4">
              <div className="relative flex-shrink-0">
                <Sparkles size={20} className="text-th-primary" />
                <span className="absolute -top-0.5 -right-0.5 w-2 h-2 bg-th-primary rounded-full animate-ping" />
              </div>
              <div>
                <p className="text-sm font-semibold text-th-text">AI 分析中</p>
                <p className="text-xs text-th-text-3 mt-0.5">分析所有參與代理人的對話…</p>
              </div>
            </div>
            <div className="space-y-1.5 max-h-48 overflow-y-auto">
              {analyzeProgress.length === 0 && (
                <p className="text-xs text-th-text-3 italic">正在初始化…</p>
              )}
              {analyzeProgress.map((msg, i) => (
                <div key={i} className="flex items-start gap-2 text-xs text-th-text-2">
                  {i === analyzeProgress.length - 1
                    ? <Loader2 size={12} className="animate-spin text-th-primary flex-shrink-0 mt-0.5" />
                    : <span className="text-th-primary flex-shrink-0 mt-0.5">✓</span>
                  }
                  <span>{msg}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Insight Preview Modal */}
      {insightModal && (
        <InsightModal
          insight={insightModal}
          onClose={() => setInsightModal(null)}
          onPublish={async (status) => {
            try {
              await api.piSessionInsightPublish(insightModal.sessionId, status)
              setInsightModal(null)
            } catch (err: any) {
              alert(`操作失敗：${err.message}`)
            }
          }}
        />
      )}
    </div>
  )
}

function AssistantTextBubble({
  text,
  presentation,
  sessionId,
  agentId,
  timestamp,
  usage,
  streaming = false,
}: {
  text: string
  presentation: 'commentary' | 'final'
  sessionId: string
  agentId: string
  timestamp?: string
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; totalCostUsd: number }
  streaming?: boolean
}) {
  const markdownComponents = useMemo(
    () => makeAiMarkdownComponents(sessionId, agentId),
    [sessionId, agentId],
  )

  return (
    <div className="max-w-[82%] min-w-0 rounded-2xl rounded-tl-sm bg-th-surface border border-th-border-2 px-4 py-2.5 text-sm text-th-text shadow-card-md ring-1 ring-white/40 dark:ring-white/5">
      {presentation === 'commentary' && (
        <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-sky-600 dark:text-sky-400">進度</p>
      )}
      <div className="ai-message prose prose-sm dark:prose-invert max-w-none overflow-x-auto">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={[rehypeHighlight]}
          components={markdownComponents}
        >{text}</ReactMarkdown>
      </div>
      {(timestamp || streaming) && (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <p className="flex items-center gap-1 text-[11px] text-th-text-3">
            {streaming && <Loader2 size={10} className="animate-spin" />}
            {streaming
              ? '生成中…'
              : `AI · ${new Date(timestamp!).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' })}`}
          </p>
          {usage && (
            <p className="text-[10px] text-th-text-3/60 tabular-nums">
              ctx {(usage.inputTokens / 1000).toFixed(1)}k · out {(usage.outputTokens / 1000).toFixed(1)}k
              {usage.cacheReadTokens > 0 && ` · cache ${(usage.cacheReadTokens / 1000).toFixed(1)}k`}
              {usage.totalCostUsd > 0 && ` · $${usage.totalCostUsd.toFixed(4)}`}
            </p>
          )}
        </div>
      )}
    </div>
  )
}

const MessageBubble = memo(function MessageBubble({ msg, displayName, usage, sessionId, agentId }: {
  msg: ChatMessage
  displayName: string
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; totalCostUsd: number }
  sessionId: string
  agentId: string
}) {
  if (msg.role === 'toolResult') {
    return (
      <div className="flex justify-start">
        <div className="w-full min-w-0 max-w-[82%]">
          <AgentExecutionBlocks message={msg} />
        </div>
      </div>
    )
  }

  if (msg.role === 'assistant') {
    return (
      <AgentExecutionBlocks
        message={msg}
        renderText={(text, context) => (
          <AssistantTextBubble
            text={text}
            presentation={context.presentation}
            sessionId={sessionId}
            agentId={agentId}
            timestamp={context.isLastText ? msg.timestamp : undefined}
            usage={context.isLastText ? usage : undefined}
          />
        )}
      />
    )
  }

  return (
    <div className="flex justify-end">
      <div className="max-w-[82%] min-w-0 rounded-2xl rounded-tr-sm bg-gradient-to-b from-th-primary to-th-primary-2 px-4 py-2.5 text-sm text-white shadow-card">
        <p className="whitespace-pre-wrap break-words">{msg.content}</p>
        <div className="mt-1 flex flex-wrap items-center justify-end gap-2">
          <p className="text-[11px] text-blue-200/70">
            {displayName} · {new Date(msg.timestamp).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' })}
          </p>
        </div>
      </div>
    </div>
  )
})

function FileCard({
  card,
  sessionId,
  agentId,
}: {
  card: FileCardMeta
  sessionId: string
  agentId: string
}) {
  const [preview, setPreview] = useState(card.previewByDefault === true)
  const [textContent, setTextContent] = useState<string | null>(null)
  const [imageBlobUrl, setImageBlobUrl] = useState<string | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)

  const isImage = card.mimeType.startsWith('image/')
  const isText  = card.mimeType.startsWith('text/') || ['application/json', 'application/xml'].includes(card.mimeType)

  // 檔案卡一律使用登入者入口的檔案 API，與遠端主機／Session 無關。
  const downloadUrl = api.piWorkspaceDownloadUrl(sessionId, card.relativePath, agentId)

  const ext = card.name.split('.').pop()?.toLowerCase() ?? ''

  // SVG 特例：可直接 inline 顯示
  const isSvg = card.mimeType === 'image/svg+xml'

  const handlePreview = async () => {
    if (preview) { setPreview(false); return }

    if (isImage && !imageBlobUrl) {
      setLoadingPreview(true)
      try {
        const res = await fetchWorkspaceWithAuth(downloadUrl)
        if (res.ok) {
          const blob = await res.blob()
          setImageBlobUrl(URL.createObjectURL(blob))
        }
      } catch { /* ignore */ }
      finally { setLoadingPreview(false) }
    }

    if (isText && !textContent) {
      setLoadingPreview(true)
      try {
        const res = await fetchWorkspaceWithAuth(downloadUrl)
        const txt = await res.text()
        setTextContent(txt)
      } catch { setTextContent('（無法載入預覽）') }
      finally { setLoadingPreview(false) }
    }

    setPreview(true)
  }

  useEffect(() => {
    if (!card.previewByDefault || !isImage) return
    const controller = new AbortController()
    let createdUrl: string | null = null
    setPreview(true)
    setLoadingPreview(true)
    fetchWorkspaceWithAuth(downloadUrl, controller.signal)
      .then(async res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        createdUrl = URL.createObjectURL(await res.blob())
        setImageBlobUrl(createdUrl)
      })
      .catch(error => {
        if (error instanceof DOMException && error.name === 'AbortError') return
      })
      .finally(() => setLoadingPreview(false))
    return () => {
      controller.abort()
      if (createdUrl) URL.revokeObjectURL(createdUrl)
    }
  }, [card.previewByDefault, downloadUrl, isImage])

  // 清理 blob URL（元件卸載時）
  const blobRef = useRef<string | null>(null)
  if (imageBlobUrl && imageBlobUrl !== blobRef.current) blobRef.current = imageBlobUrl
  useEffect(() => () => { if (blobRef.current) URL.revokeObjectURL(blobRef.current) }, [])

  return (
    <div className="rounded-xl border border-th-border bg-th-surface shadow-sm overflow-hidden">
      {/* Header bar */}
      <div className="flex items-center gap-2 px-3 py-2 bg-th-subtle border-b border-th-border">
        {isImage
          ? <Image size={13} className="flex-shrink-0 text-blue-500" strokeWidth={1.8} />
          : <FileText size={13} className="flex-shrink-0 text-th-primary" strokeWidth={1.8} />
        }
        <span className="flex-1 text-xs font-medium text-th-text truncate min-w-0">{card.name}</span>
        <span className="text-[10px] text-th-text-3 flex-shrink-0 tabular-nums">{formatBytes(card.sizeBytes)}</span>

        {/* Preview toggle */}
        {(isImage || isText) && (
          <button
            onClick={handlePreview}
            className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-th-text-3 hover:text-th-primary hover:bg-th-primary/10 transition-colors flex-shrink-0"
            title={preview ? '收合預覽' : '預覽'}
          >
            {loadingPreview
              ? <Loader2 size={11} className="animate-spin" />
              : <Eye size={11} />
            }
            <span>{preview ? '收合' : '預覽'}</span>
          </button>
        )}

        {/* Download */}
        <button
          onClick={() => downloadWithAuth(downloadUrl, card.name)}
          className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] text-th-text-3 hover:text-th-primary hover:bg-th-primary/10 transition-colors flex-shrink-0"
          title="下載"
        >
          <Download size={11} />
          <span>下載</span>
        </button>
      </div>

      {/* Preview area */}
      {preview && isImage && (
        <div className="min-h-24 p-2 bg-th-bg flex items-center justify-center">
          {imageBlobUrl
            ? <img src={imageBlobUrl} alt={card.name} className="max-w-full max-h-96 rounded object-contain" />
            : loadingPreview
              ? <Loader2 size={16} className="animate-spin text-th-text-3" />
              : <span className="text-xs text-th-text-3 py-4">圖片載入失敗</span>
          }
        </div>
      )}

      {preview && isText && (
        <div className="overflow-auto max-h-80">
          {card.mimeType === 'text/markdown' ? (
            <div className="ai-message prose prose-sm dark:prose-invert max-w-none px-4 py-3">
              <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]}>
                {textContent ?? ''}
              </ReactMarkdown>
            </div>
          ) : isSvg ? (
            <div
              className="p-3 flex justify-center"
              dangerouslySetInnerHTML={{ __html: textContent ?? '' }}
            />
          ) : (
            <pre className="text-[11px] font-mono text-th-text-2 p-3 leading-relaxed whitespace-pre-wrap break-all">
              <code className={ext ? `language-${ext}` : ''}>{textContent ?? ''}</code>
            </pre>
          )}
        </div>
      )}
    </div>
  )
}

// ── InsightModal ──────────────────────────────────────────────────────────────

function InsightModal({
  insight,
  onClose,
  onPublish,
}: {
  insight: InsightRecord
  onClose: () => void
  onPublish: (status: 'public' | 'private') => Promise<void>
}) {
  const [publishing, setPublishing] = useState(false)

  const handlePublish = async (status: 'public' | 'private') => {
    setPublishing(true)
    try { await onPublish(status) } finally { setPublishing(false) }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="bg-th-surface border border-th-border rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between px-5 py-4 border-b border-th-border flex-shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles size={16} className="text-th-primary flex-shrink-0" />
            <span className="text-sm font-semibold text-th-text truncate">
              {insight.title ?? '對話分析'}
            </span>
            {insight.isPartial && (
              <span className="text-[10px] bg-yellow-500/20 text-yellow-600 dark:text-yellow-400 px-1.5 py-0.5 rounded flex-shrink-0">部分</span>
            )}
          </div>
          <button onClick={onClose} className="p-1 rounded hover:bg-th-hover text-th-text-3 flex-shrink-0">
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4 text-sm">
          {/* Summary */}
          {insight.summary && (
            <div>
              <p className="text-xs font-semibold text-th-text-3 uppercase tracking-wide mb-1">摘要</p>
              <p className="text-th-text leading-relaxed">{insight.summary}</p>
            </div>
          )}

          {/* Meta */}
          <div className="flex flex-wrap gap-2 text-[11px] text-th-text-3">
            <span>參與代理人：{insight.agentsInvolved.join(', ')}</span>
            <span>·</span>
            <span>對話輪次：{insight.turnCount}</span>
            {insight.a2aCount > 0 && <><span>·</span><span>A2A 協作：{insight.a2aCount}</span></>}
          </div>

          {/* Tags */}
          {insight.tags.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {insight.tags.map((t) => (
                <span key={t} className="px-2 py-0.5 bg-th-primary/10 text-th-primary rounded-full text-[11px]">{t}</span>
              ))}
            </div>
          )}

          {/* User prompts */}
          {insight.userPrompts.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-th-text-3 uppercase tracking-wide mb-2">你說了哪些有效問法</p>
              <ul className="space-y-1">
                {insight.userPrompts.map((p, i) => (
                  <li key={i} className="flex gap-2 text-th-text-2">
                    <span className="text-th-primary flex-shrink-0">›</span>
                    <span className="leading-relaxed">{p.text}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Suggested prompts */}
          {insight.suggestedPrompts.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-th-text-3 uppercase tracking-wide mb-2">建議的更好問法</p>
              <ul className="space-y-2">
                {insight.suggestedPrompts.map((p, i) => (
                  <li key={i} className="border border-th-border-2 rounded-lg px-3 py-2 bg-th-hover/50">
                    <p className="text-th-text font-medium">{p.text}</p>
                    <p className="text-[11px] text-th-text-3 mt-0.5">{p.why}</p>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* QA patterns */}
          {insight.qaPatterns.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-th-text-3 uppercase tracking-wide mb-2">常見問題應對模式</p>
              <ul className="space-y-2">
                {insight.qaPatterns.map((p, i) => (
                  <li key={i} className="border border-th-border-2 rounded-lg px-3 py-2">
                    <p className="text-[11px] text-th-text-3">{p.situation}</p>
                    <p className="text-th-text mt-0.5">{p.approach}</p>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-th-border flex-shrink-0">
          <button
            onClick={onClose}
            disabled={publishing}
            className="px-3 py-1.5 text-xs text-th-text-3 hover:text-th-text transition-colors"
          >
            取消
          </button>
          <button
            onClick={() => handlePublish('private')}
            disabled={publishing}
            className="px-3 py-1.5 text-xs border border-th-border rounded-lg text-th-text hover:bg-th-hover transition-colors"
          >
            僅自己
          </button>
          <button
            onClick={() => handlePublish('public')}
            disabled={publishing}
            className="px-3 py-1.5 text-xs bg-th-primary text-white rounded-lg hover:bg-th-primary/90 transition-colors flex items-center gap-1.5"
          >
            {publishing ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
            公開到排行榜
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Workspace File Tree ───────────────────────────────────────────────────────

type FileTreeNode =
  | { type: 'file'; name: string; relativePath: string; size: number }
  | { type: 'dir'; name: string; relativePath: string; children: FileTreeNode[] }

function buildFileTree(files: WorkspaceFile[]): FileTreeNode[] {
  const result: FileTreeNode[] = []
  const dirIndex = new Map<string, { type: 'dir'; name: string; relativePath: string; children: FileTreeNode[] }>()

  const getOrCreateDir = (parts: string[]): { type: 'dir'; name: string; relativePath: string; children: FileTreeNode[] } => {
    const key = parts.join('/')
    if (dirIndex.has(key)) return dirIndex.get(key)!
    const node = { type: 'dir' as const, name: parts[parts.length - 1], relativePath: key, children: [] }
    dirIndex.set(key, node)
    if (parts.length === 1) {
      result.push(node)
    } else {
      const parent = getOrCreateDir(parts.slice(0, -1))
      parent.children.push(node)
    }
    return node
  }

  for (const f of files) {
    const parts = f.relativePath.split('/')
    if (parts.length === 1) {
      result.push({ type: 'file', name: f.name, relativePath: f.relativePath, size: f.size })
    } else {
      const parent = getOrCreateDir(parts.slice(0, -1))
      parent.children.push({ type: 'file', name: f.name, relativePath: f.relativePath, size: f.size })
    }
  }

  return result
}

function WorkspaceFileTree({ files, sessionId, agentId, onDelete, onError, onSelect }: {
  files: WorkspaceFile[]
  onSelect?: (path: string) => void
  sessionId: string
  agentId: string
  onDelete: (path: string, isDir: boolean) => void
  onError: (msg: string) => void
}) {
  const tree = useMemo(() => buildFileTree(files), [files])
  return (
    <div>
      {tree.map(node => (
        <WorkspaceTreeNode
          key={node.relativePath}
          node={node}
          depth={0}
          sessionId={sessionId}
          agentId={agentId}
          onDelete={onDelete}
          onError={onError}
          onSelect={onSelect}
        />
      ))}
    </div>
  )
}

function WorkspaceTreeNode({ node, depth, sessionId, agentId, onDelete, onError, onSelect }: {
  node: FileTreeNode
  onSelect?: (path: string) => void
  depth: number
  sessionId: string
  agentId: string
  onDelete: (path: string, isDir: boolean) => void
  onError: (msg: string) => void
}) {
  const [expanded, setExpanded] = useState(true)
  const pl = `${10 + depth * 10}px`

  if (node.type === 'file') {
    return (
      <div
        className="group flex items-center gap-1 py-1 hover:bg-th-hover transition-colors"
        style={{ paddingLeft: pl, paddingRight: '6px' }}
      >
        <FileText size={11} className="flex-shrink-0 text-th-primary" />
        <span className="flex-1 text-[11px] text-th-text truncate min-w-0" title={node.relativePath}>{node.name}</span>
        <span className="text-[10px] text-th-text-3 flex-shrink-0 tabular-nums">{formatBytes(node.size)}</span>
        {onSelect && <button onClick={() => onSelect(node.relativePath)} className="p-0.5 text-th-text-3 hover:text-th-primary" title="加入本輪附件"><Paperclip size={10} /></button>}
        <button
          onClick={() => downloadWithAuth(api.piWorkspaceDownloadUrl(sessionId, node.relativePath, agentId), node.name)}
          className="opacity-0 group-hover:opacity-100 p-0.5 rounded text-th-text-3 hover:text-th-primary transition-all flex-shrink-0"
          title="下載"
        >
          <Download size={10} />
        </button>
        <button
          onClick={async () => {
            try {
              await api.piWorkspaceFileDelete(sessionId, node.relativePath, agentId)
              onDelete(node.relativePath, false)
            } catch {
              onError(`刪除失敗：${node.name}`)
            }
          }}
          className="opacity-0 group-hover:opacity-100 p-0.5 rounded text-th-text-3 hover:text-red-500 transition-all flex-shrink-0"
          title="刪除檔案"
        >
          <X size={10} />
        </button>
      </div>
    )
  }

  return (
    <div>
      <div
        className="group flex items-center gap-1 py-1 hover:bg-th-hover transition-colors cursor-pointer"
        style={{ paddingLeft: pl, paddingRight: '6px' }}
        onClick={() => setExpanded(v => !v)}
      >
        {expanded
          ? <FolderOpen size={11} className="flex-shrink-0 text-amber-500" />
          : <Folder size={11} className="flex-shrink-0 text-amber-500" />
        }
        <span className="flex-1 text-[11px] font-medium text-th-text truncate min-w-0">{node.name}</span>
        <ChevronDown size={9} className={clsx('text-th-text-3 transition-transform flex-shrink-0 mr-0.5', !expanded && '-rotate-90')} />
        <button
          onClick={async (e) => {
            e.stopPropagation()
            try {
              await api.piWorkspaceFileDelete(sessionId, node.relativePath, agentId)
              onDelete(node.relativePath, true)
            } catch {
              onError(`刪除失敗：${node.name}/`)
            }
          }}
          className="opacity-0 group-hover:opacity-100 p-0.5 rounded text-th-text-3 hover:text-red-500 transition-all flex-shrink-0"
          title="刪除資料夾"
        >
          <Trash2 size={10} />
        </button>
      </div>
      {expanded && node.children.map(child => (
        <WorkspaceTreeNode
          key={child.relativePath}
          node={child}
          depth={depth + 1}
          sessionId={sessionId}
          agentId={agentId}
          onDelete={onDelete}
          onError={onError}
          onSelect={onSelect}
        />
      ))}
    </div>
  )
}
