/**
 * AppContext.tsx — nanoclaw-pi-web
 * 主題切換 + orchestrator WebSocket 連線管理
 */
import {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  useCallback,
  type ReactNode,
} from 'react'
import { STORAGE_KEYS, getStorage, setStorage } from '../lib/storage'

export type Theme = 'light' | 'dark'

export interface LlmStreamEvent {
  sessionId: string
  chunk: string
  phase: string
  type: string
  field?: string
  tool?: string
  input?: Record<string, unknown>
  title?: string
  output?: string
  error?: string
  elapsed?: number
}

export type LlmStreamHandler = (ev: LlmStreamEvent) => void

interface AppCtx {
  wsConnected: boolean
  /** true = orchestrator API 可達（30 秒輪詢） */
  apiConnected: boolean
  theme: Theme
  toggleTheme: () => void
  wsSend: (data: unknown) => void
  onLlmStream: (handler: LlmStreamHandler) => () => void
}

const Ctx = createContext<AppCtx | null>(null)

function createWsConnection(
  onEvent: (ev: { type: string; data?: unknown }) => void,
  onStatusChange: (connected: boolean) => void,
) {
  const apiKey = getStorage(STORAGE_KEYS.apiKey, 'dev-key')
  // 傳入 memberToken 讓伺服器能分辨使用者身份，需要按使用者統計 WS 連線數（同一筆電腦多個分頁不影響其他人）
  const memberToken = getStorage(STORAGE_KEYS.memberToken) ?? ''
  const wsBase = window.location.origin.replace(/^http/, 'ws')
  let ws: WebSocket | null = null
  let closed = false

  function connect() {
    if (closed) return
    const params = new URLSearchParams({ apiKey })
    if (memberToken) params.set('token', memberToken)
    ws = new WebSocket(`${wsBase}/api/orchestration/api/ws?${params.toString()}`)
    ws.onopen = () => onStatusChange(true)
    ws.onclose = () => {
      onStatusChange(false)
      if (!closed) setTimeout(connect, 5_000)
    }
    ws.onerror = () => { ws?.close() }
    ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data as string) as { type: string; data?: unknown }
        // 伺服器改用 native WS ping frame（ws.ping()），瀏覽器自動回 pong，
        // 不再發送 application-level { type: 'ping' } 訊息，此分支僅保留向下相容
        if (msg.type === 'ping') return
        onEvent(msg)
      } catch { /* ignore */ }
    }
  }

  connect()
  return {
    send: (data: unknown) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data))
    },
    close: () => {
      closed = true
      ws?.close()
    },
  }
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState<Theme>(() => {
    return (getStorage(STORAGE_KEYS.theme) as Theme) || 'light'
  })
  const [wsConnected, setWsConnected] = useState(false)
  const [apiConnected, setApiConnected] = useState(false)
  const llmHandlersRef = useRef<Set<LlmStreamHandler>>(new Set())
  const wsRef = useRef<ReturnType<typeof createWsConnection> | null>(null)

  useEffect(() => {
    const root = document.documentElement
    if (theme === 'dark') root.classList.add('dark')
    else root.classList.remove('dark')
    setStorage(STORAGE_KEYS.theme, theme)
  }, [theme])

  const toggleTheme = () => setTheme(t => t === 'dark' ? 'light' : 'dark')

  useEffect(() => {
    wsRef.current?.close()
    wsRef.current = createWsConnection(
      (ev) => {
        if (ev.type === 'llm_stream' && ev.data) {
          const data = ev.data as LlmStreamEvent
          for (const h of llmHandlersRef.current) h(data)
        }
      },
      setWsConnected,
    )
    return () => wsRef.current?.close()
  }, [])

  // 輪詢 orchestrator /health 確認 API 可達
  // 離線時縮短間隔（5s）讓恢復更快被偵測到，上線後延長（30s）
  useEffect(() => {
    let id: ReturnType<typeof setTimeout>
    let mounted = true

    const check = async () => {
      const ok = await fetch('/api/orchestration/health', { signal: AbortSignal.timeout(4000) })
        .then(r => r.ok)
        .catch(() => false)
      if (!mounted) return
      setApiConnected(ok)
      id = setTimeout(check, ok ? 30_000 : 5_000)
    }

    check()
    return () => { mounted = false; clearTimeout(id) }
  }, [])

  const wsSend = useCallback((data: unknown) => wsRef.current?.send(data), [])

  const onLlmStream = useCallback((handler: LlmStreamHandler) => {
    llmHandlersRef.current.add(handler)
    return () => { llmHandlersRef.current.delete(handler) }
  }, [])

  return (
    <Ctx.Provider value={{ wsConnected, apiConnected, theme, toggleTheme, wsSend, onLlmStream }}>
      {children}
    </Ctx.Provider>
  )
}

export const useApp = () => {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error('useApp outside AppProvider')
  return ctx
}
