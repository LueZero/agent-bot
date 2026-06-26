import { useState, type FormEvent } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import { Eye, EyeOff, Layers } from 'lucide-react'

export default function LoginPage() {
  const { login } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()

  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPw, setShowPw]     = useState(false)
  const [error, setError]       = useState<string | null>(null)
  const [loading, setLoading]   = useState(false)

  const from = (location.state as { from?: string })?.from ?? '/agents'

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!username.trim() || !password) return
    setError(null)
    setLoading(true)
    try {
      await login(username.trim(), password)
      navigate(from, { replace: true })
    } catch (err) {
      setError(err instanceof Error ? err.message : '登入失敗')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center relative overflow-hidden bg-th-bg">

      {/* 背景裝飾層 */}
      <div className="absolute inset-0 tech-grid opacity-60 pointer-events-none" />

      {/* 藍色光暈 */}
      <div className="absolute top-1/4 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[600px] h-[600px] rounded-full pointer-events-none"
        style={{ background: 'radial-gradient(circle, var(--th-glow-primary) 0%, transparent 65%)' }} />

      {/* 右下角裝飾光 */}
      <div className="absolute bottom-0 right-0 w-80 h-80 pointer-events-none"
        style={{ background: 'radial-gradient(circle at bottom right, var(--th-glow-accent) 0%, transparent 60%)' }} />

      {/* 登入卡片 */}
      <div className="relative w-full max-w-sm mx-4 animate-scale-in">
        {/* 頂部裝飾線 */}
        <div className="h-px w-full bg-gradient-to-r from-transparent via-th-primary to-transparent mb-8 opacity-60" />

        {/* 品牌 */}
        <div className="text-center mb-8">
          {/* Logo 圖示 */}
          <div className="inline-flex items-center justify-center w-14 h-14 rounded-2xl mb-5
            bg-gradient-to-br from-th-primary to-[var(--th-accent)] shadow-glow-blue">
            <Layers size={26} strokeWidth={1.8} className="text-white" />
          </div>
          <h1 className="text-2xl font-bold tracking-[0.06em] text-th-text font-mono">CLAW</h1>
          <div className="flex items-center justify-center gap-2 mt-2">
            <span className="h-px w-8 bg-th-border" />
            <p className="text-[11px] font-medium text-th-text-3 uppercase tracking-[0.18em]">Smart Factory Console</p>
            <span className="h-px w-8 bg-th-border" />
          </div>
        </div>

        {/* 卡片本體 */}
        <div className="relative rounded-2xl border border-th-border shadow-elevation-1 overflow-hidden glass">
          {/* HUD 角框 */}
          <span className="absolute top-3 left-3 w-3 h-3 border-t border-l border-th-primary/50 rounded-tl pointer-events-none" />
          <span className="absolute top-3 right-3 w-3 h-3 border-t border-r border-th-primary/50 rounded-tr pointer-events-none" />
          <span className="absolute bottom-3 left-3 w-3 h-3 border-b border-l border-th-primary/50 rounded-bl pointer-events-none" />
          <span className="absolute bottom-3 right-3 w-3 h-3 border-b border-r border-th-primary/50 rounded-br pointer-events-none" />

          <form onSubmit={handleSubmit} className="p-6 space-y-5">
            {/* 帳號 */}
            <div className="space-y-1.5">
              <label className="text-[11px] font-bold uppercase tracking-[0.15em] text-th-text-3">帳號</label>
              <input
                type="text"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="輸入帳號"
                className="w-full px-4 py-3 rounded-xl border border-th-border bg-th-surface/50 text-th-text
                  placeholder:text-th-text-3 text-sm
                  focus:outline-none focus:ring-2 focus:ring-th-primary/30 focus:border-th-primary
                  transition-all duration-150"
                disabled={loading}
                required
              />
            </div>

            {/* 密碼 */}
            <div className="space-y-1.5">
              <label className="text-[11px] font-bold uppercase tracking-[0.15em] text-th-text-3">密碼</label>
              <div className="relative">
                <input
                  type={showPw ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="輸入密碼"
                  className="w-full px-4 py-3 pr-11 rounded-xl border border-th-border bg-th-surface/50 text-th-text
                    placeholder:text-th-text-3 text-sm
                    focus:outline-none focus:ring-2 focus:ring-th-primary/30 focus:border-th-primary
                    transition-all duration-150"
                  disabled={loading}
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPw(v => !v)}
                  tabIndex={-1}
                  className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-th-text-3 hover:text-th-text-2 transition-colors"
                >
                  {showPw ? <EyeOff size={16} strokeWidth={1.8} /> : <Eye size={16} strokeWidth={1.8} />}
                </button>
              </div>
            </div>

            {/* 錯誤訊息 */}
            {error && (
              <div className="flex items-center gap-2.5 rounded-xl bg-red-500/10 border border-red-500/20 px-4 py-3 animate-fade-in">
                <span className="w-1.5 h-1.5 rounded-full bg-red-500 flex-shrink-0 shadow-[0_0_6px_rgba(239,68,68,.6)]" />
                <p className="text-[13px] text-red-500">{error}</p>
              </div>
            )}

            {/* 送出 */}
            <button
              type="submit"
              disabled={loading}
              className="relative w-full py-3 rounded-xl font-semibold text-sm text-white tracking-wider
                bg-gradient-to-r from-th-primary to-[var(--th-accent)]
                hover:from-th-primary-2 hover:to-th-primary
                disabled:opacity-50 disabled:cursor-not-allowed
                transition-all duration-200 active:scale-[0.98]
                shadow-glow-sm hover:shadow-glow-blue"
            >
              {loading ? (
                <span className="flex items-center justify-center gap-2">
                  <svg className="animate-spin h-4 w-4" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                  </svg>
                  驗證中…
                </span>
              ) : '登入'}
            </button>
          </form>
        </div>

        {/* 底部裝飾線 */}
        <div className="h-px w-full bg-gradient-to-r from-transparent via-th-border to-transparent mt-8 opacity-60" />

        <p className="text-center text-[10px] text-th-text-3 mt-4 font-mono tracking-widest">
          NANOCLAW · PI CONSOLE
        </p>
      </div>
    </div>
  )
}
