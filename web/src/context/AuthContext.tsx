/**
 * AuthContext.tsx — nanoclaw-pi-web
 * 會員 JWT 認證，API 指向 /api/orchestration (→ localhost:9000)
 */
import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  type ReactNode,
} from 'react'
import { STORAGE_KEYS, getStorage, setStorage, removeStorage } from '../lib/storage'

// ── Types ─────────────────────────────────────────────────────────────────────

export interface MemberPermission {
  groupFolder: string
  canView: boolean
  canChat: boolean
  canUpload: boolean
  canSelectAgent: boolean
  canSwitchSession: boolean
  canViewHistory: boolean
  canSlashCmd: boolean
  canSchedule: boolean
  allowedAgents: string[] | null
  maxFileSizeMb: number | null
}

export interface MemberUser {
  id: string
  username: string
  display_name: string
  email: string | null
  department: string | null
  company: string | null
  auth_source: 'ad' | 'manual'
  is_admin: boolean
  is_active: boolean
  created_at: string
  last_login_at: string | null
  permissions: MemberPermission[]
  menuPermissions: string[]
}

interface AuthCtx {
  member: MemberUser | null
  token: string | null
  isLoading: boolean
  login: (username: string, password: string) => Promise<void>
  logout: () => Promise<void>
  refreshMe: () => Promise<void>
}

const AuthContext = createContext<AuthCtx | null>(null)
const ORCH_BASE = '/api'

export function AuthProvider({ children }: { children: ReactNode }) {
  const [token, setToken] = useState<string | null>(
    () => getStorage(STORAGE_KEYS.memberToken) || null,
  )
  const [member, setMember] = useState<MemberUser | null>(null)
  const [isLoading, setIsLoading] = useState(true)

  useEffect(() => {
    if (!token) {
      setIsLoading(false)
      return
    }
    ;(async () => {
      try {
        const res = await fetch(`${ORCH_BASE}/members/auth/me`, {
          headers: { Authorization: `Bearer ${token}` },
          // timeout 防止 API 時料套 / 容器啟動中導致無限卡在「系統載入中」
          signal: AbortSignal.timeout(8000),
        })
        if (res.ok) {
          setMember(await res.json() as MemberUser)
        } else {
          removeStorage(STORAGE_KEYS.memberToken)
          setToken(null)
          setMember(null)
        }
      } catch {
        // 暫時性網路錯誤 / 逾時 → 不清除 token，讓用戶可以重試
      } finally {
        setIsLoading(false)
      }
    })()
  }, [])

  const login = useCallback(async (username: string, password: string) => {
    const res = await fetch(`${ORCH_BASE}/members/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Login failed' })) as { error?: string }
      throw new Error(err.error || 'Login failed')
    }
    const data = await res.json() as { token: string; user: MemberUser }
    setStorage(STORAGE_KEYS.memberToken, data.token)
    setToken(data.token)
    setMember(data.user)
  }, [])

  const logout = useCallback(async () => {
    if (token) {
      try {
        await fetch(`${ORCH_BASE}/members/auth/logout`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        })
      } catch { /* non-fatal */ }
    }
    removeStorage(STORAGE_KEYS.memberToken)
    setToken(null)
    setMember(null)
  }, [token])

  const refreshMe = useCallback(async () => {
    if (!token) return
    try {
      const res = await fetch(`${ORCH_BASE}/members/auth/me`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000),
      })
      if (res.ok) setMember(await res.json() as MemberUser)
    } catch { /* non-fatal */ }
  }, [token])

  return (
    <AuthContext.Provider value={{ member, token, isLoading, login, logout, refreshMe }}>
      {children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth outside AuthProvider')
  return ctx
}
