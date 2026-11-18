import { useId, useState } from 'react'
import { Link, NavLink, useNavigate, useLocation } from 'react-router-dom'
import { Sun, Moon, ChevronDown, Menu, X, LogOut, KeyRound, WifiOff } from 'lucide-react'
import { useApp } from '../context/AppContext'
import { useAuth } from '../context/AuthContext'
import clsx from 'clsx'
import { NAV_GROUPS, flattenNavChildren, isNavItem } from '../nav'
import type { NavChild, NavGroupDef, NavItem } from '../nav'
import { getActiveNavItem } from '../lib/nav-active'

// ── 權限過濾 ──────────────────────────────────────────────────
function filterNavGroups(groups: NavGroupDef[], menuPermissions: string[], isAdmin: boolean) {
  if (isAdmin) return groups
  const allowed = new Set(menuPermissions)

  const filterChildren = (children: NavChild[]): NavChild[] => children.flatMap<NavChild>((child) => {
    if (isNavItem(child)) {
      return !child.menuKey || allowed.has(child.menuKey) ? [child] : []
    }
    const nested = child.children.filter(n => !n.menuKey || allowed.has(n.menuKey))
    return nested.length > 0 ? [{ ...child, children: nested }] : []
  })

  return groups
    .map(g => ({ ...g, children: filterChildren(g.children) }))
    .filter(g => g.children.length > 0)
}

// ── 改密碼 Modal ──────────────────────────────────────────────
function ChangePasswordModal({ onClose }: { onClose: () => void }) {
  const { token } = useAuth()
  const [cur, setCur] = useState('')
  const [next, setNext] = useState('')
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const handleSave = async () => {
    if (!cur || next.length < 8) {
      setMsg({ ok: false, text: '新密碼需至少 8 個字元' })
      return
    }
    setSaving(true)
    setMsg(null)
    try {
      const res = await fetch('/api/members/auth/me/password', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ currentPassword: cur, newPassword: next }),
      })
      if (res.ok) {
        setMsg({ ok: true, text: '密碼已更新' })
        setCur(''); setNext('')
      } else {
        const e = await res.json().catch(() => ({ error: '' })) as { error?: string }
        setMsg({ ok: false, text: e.error ?? '更新失敗' })
      }
    } catch { setMsg({ ok: false, text: '網路錯誤' }) }
    setSaving(false)
  }

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-[60] p-4 animate-fade-in">
      <div className="bg-th-surface border border-th-border rounded-2xl w-full max-w-sm shadow-elevation-1 animate-scale-in">
        <div className="flex items-center justify-between px-5 py-4 border-b border-th-border">
          <div className="flex items-center gap-2">
            <span className="w-[3px] h-4 rounded-sm bg-th-primary shadow-glow-sm" />
            <h3 className="font-semibold text-th-text text-sm tracking-tight">修改密碼</h3>
          </div>
          <button onClick={onClose}
            className="p-1 rounded-md text-th-text-3 hover:text-th-text hover:bg-th-hover transition-all">
            <X size={15} />
          </button>
        </div>
        <div className="p-5 space-y-4">
          <div>
            <label className="text-[11px] font-bold uppercase tracking-[0.15em] text-th-text-3 block mb-1.5">目前密碼</label>
            <input type="password" value={cur} onChange={e => setCur(e.target.value)}
              className="w-full px-3 py-2.5 rounded-xl border border-th-border bg-th-subtle text-th-text text-sm
                focus:outline-none focus:ring-2 focus:ring-th-primary/30 focus:border-th-primary
                transition-all duration-150 placeholder:text-th-text-3" />
          </div>
          <div>
            <label className="text-[11px] font-bold uppercase tracking-[0.15em] text-th-text-3 block mb-1.5">新密碼（至少 8 字元）</label>
            <input type="password" value={next} onChange={e => setNext(e.target.value)}
              className="w-full px-3 py-2.5 rounded-xl border border-th-border bg-th-subtle text-th-text text-sm
                focus:outline-none focus:ring-2 focus:ring-th-primary/30 focus:border-th-primary
                transition-all duration-150 placeholder:text-th-text-3" />
          </div>
          {msg && (
            <p className={clsx(
              'text-xs px-3 py-2.5 rounded-xl flex items-center gap-2',
              msg.ok
                ? 'bg-emerald-500/10 text-emerald-500 border border-emerald-500/20'
                : 'bg-red-500/10 text-red-500 border border-red-500/20',
            )}>
              <span className={clsx('w-1.5 h-1.5 rounded-full flex-shrink-0', msg.ok ? 'bg-emerald-500' : 'bg-red-500')} />
              {msg.text}
            </p>
          )}
        </div>
        <div className="flex justify-end gap-2 px-5 py-4 border-t border-th-border">
          <button onClick={onClose}
            className="px-4 py-2 text-sm rounded-xl border border-th-border text-th-text-2 hover:text-th-text hover:bg-th-hover transition-all">
            取消
          </button>
          <button onClick={handleSave} disabled={saving}
            className="px-4 py-2 text-sm rounded-xl bg-th-primary hover:bg-th-primary-2 text-white
              disabled:opacity-50 transition-all shadow-glow-sm">
            {saving ? '儲存中…' : '儲存'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── 使用者頭像縮寫 ────────────────────────────────────────────
function UserAvatar({ name, isAdmin }: { name: string; isAdmin: boolean }) {
  const initials = name.slice(0, 2).toUpperCase()
  return (
    <div className={clsx(
      'flex-shrink-0 w-8 h-8 rounded-xl flex items-center justify-center text-xs font-bold tracking-wider',
      isAdmin
        ? 'bg-gradient-to-br from-rose-500 to-orange-500 text-white shadow-[0_0_10px_rgba(239,68,68,.3)]'
        : 'bg-gradient-to-br from-th-primary to-[var(--th-accent)] text-white shadow-glow-sm',
    )}>
      {initials}
    </div>
  )
}

// ── NavGroup ──────────────────────────────────────────────────
function NavLinkItem({ item, activeTo, nested = false }: {
  item: NavItem
  activeTo?: string
  nested?: boolean
}) {
  const { to, icon: Icon, label } = item
  const active = activeTo === to
  return (
    <Link to={to} aria-current={active ? 'page' : undefined}
      className={clsx(
        'relative flex items-center gap-3 py-2 rounded-xl text-[13px] font-medium transition-all duration-150',
        nested ? 'px-3 ml-4' : 'px-3',
        active
          ? 'bg-th-primary-soft text-th-primary'
          : 'text-th-text-2 hover:bg-th-hover hover:text-th-text',
      )}
    >
      {active && (
        <span className="absolute left-0 top-2 bottom-2 w-[3px] rounded-r-full bg-th-primary shadow-glow-sm" />
      )}
      <Icon size={15} className="flex-shrink-0" strokeWidth={active ? 2.2 : 1.8} />
      <span>{label}</span>
    </Link>
  )
}

function NavSubGroup({ group, children, activeTo }: {
  group: string
  children: NavItem[]
  activeTo?: string
}) {
  return (
    <div className="pt-1">
      <div className="px-3 py-1 text-[10px] font-bold tracking-[0.18em] text-th-text-3 uppercase font-mono">
        {group}
      </div>
      <div className="space-y-0.5 border-l border-th-border/70 ml-3 pl-1">
        {children.map(item => <NavLinkItem key={item.to} item={item} activeTo={activeTo} nested />)}
      </div>
    </div>
  )
}

function NavGroup({ group, children, activeTo, open, onToggle }: {
  group: string
  children: NavChild[]
  activeTo?: string
  open: boolean
  onToggle: () => void
}) {
  const contentId = useId()
  return (
    <div className="mb-1">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={contentId}
        className="flex items-center gap-2 w-full px-3 py-1.5 rounded-lg text-[10px] font-bold uppercase tracking-[0.2em] text-th-text-3 hover:text-th-text-2 transition-all duration-150 select-none"
      >
        <ChevronDown size={11} strokeWidth={2.5}
          className={clsx('transition-transform duration-200 flex-shrink-0', !open && '-rotate-90')} />
        <span className="font-mono">{group}</span>
        <span className="flex-1 h-px bg-gradient-to-r from-th-border to-transparent" />
      </button>
      <div id={contentId} inert={!open}
        className={clsx('overflow-hidden transition-all duration-250', open ? 'max-h-[800px] opacity-100' : 'max-h-0 opacity-0')}>
        <div className="space-y-0.5 pt-0.5 pb-1">
          {children.map(child => isNavItem(child)
            ? <NavLinkItem key={child.to} item={child} activeTo={activeTo} />
            : <NavSubGroup key={child.group} group={child.group} children={child.children} activeTo={activeTo} />)}
        </div>
      </div>
    </div>
  )
}

// ── Sidebar 共用內容 ──────────────────────────────────────────
function SidebarContent({ onNavigate }: { onNavigate?: () => void }) {
  const { apiConnected, theme, toggleTheme } = useApp()
  const { member, logout } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const [pwModal, setPwModal] = useState(false)
  const [openGroup, setOpenGroup] = useState<string | null>('BOT')

  const handleLogout = async () => {
    await logout()
    navigate('/login', { replace: true })
  }

  const filtered = filterNavGroups(NAV_GROUPS, member?.menuPermissions ?? [], member?.is_admin === true)
  const activeTo = getActiveNavItem(filtered.flatMap(g => flattenNavChildren(g.children)), location)?.to

  return (
    <div className="flex flex-col h-full">
      {/* Logo 區 */}
      <div className="flex items-center gap-3 px-4 py-4 border-b border-th-border flex-shrink-0 relative overflow-hidden">
        <div className="absolute inset-0 bg-gradient-to-br from-th-primary/5 via-transparent to-transparent pointer-events-none" />
        <div className="relative flex-shrink-0 w-9 h-9 rounded-xl bg-gradient-to-br from-th-primary to-[var(--th-accent)] flex items-center justify-center shadow-glow-sm">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 2L2 7l10 5 10-5-10-5z"/>
            <path d="M2 17l10 5 10-5"/>
            <path d="M2 12l10 5 10-5"/>
          </svg>
        </div>
        <div className="flex-1 min-w-0">
          <div className="font-bold text-[15px] tracking-[0.08em] text-th-text font-mono">AGENT BOT</div>
          <div className="flex items-center gap-1.5 mt-0.5">
            {apiConnected ? (
              <>
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse-online" />
                <span className="text-[10px] font-mono font-semibold tracking-[0.12em] text-emerald-500">ONLINE</span>
              </>
            ) : (
              <>
                <WifiOff size={10} className="text-th-text-3" />
                <span className="text-[10px] font-mono tracking-[0.12em] text-th-text-3">OFFLINE</span>
              </>
            )}
          </div>
        </div>
      </div>

      {/* 導覽群組 */}
      <nav className="flex-1 py-2 px-2 overflow-y-auto"
        onClick={event => {
          if (event.target instanceof Element && event.target.closest('a')) onNavigate?.()
        }}>
        {filtered.map(({ group, children }) => (
          <NavGroup key={group} group={group} children={children} activeTo={activeTo}
            open={openGroup === group}
            onToggle={() => setOpenGroup(current => current === group ? null : group)} />
        ))}
      </nav>

      {/* 底部：使用者資訊 */}
      <div className="px-2 pb-3 pt-2 border-t border-th-border flex-shrink-0 space-y-0.5">
        {member && (
          <div className="flex items-center gap-2.5 px-2.5 py-2.5 mb-1 rounded-xl bg-th-subtle/60 border border-th-border/40">
            <UserAvatar name={member.display_name || member.username} isAdmin={!!member.is_admin} />
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-[13px] text-th-text truncate leading-tight">{member.display_name}</p>
              <div className="flex items-center gap-1.5 mt-0.5">
                <span className={clsx(
                  'text-[10px] font-bold font-mono tracking-wider uppercase',
                  member.is_admin ? 'text-rose-500' : 'text-th-primary',
                )}>
                  {member.is_admin ? 'Admin' : 'Member'}
                </span>
                <span className="text-th-border-2 text-[10px]">·</span>
                <span className="text-th-text-3 text-[11px] truncate font-mono">{member.username}</span>
              </div>
            </div>
          </div>
        )}
        {member?.auth_source === 'manual' && (
          <button onClick={() => setPwModal(true)}
            className="flex items-center gap-3 w-full px-3 py-2 rounded-xl text-[13px] font-medium text-th-text-2 hover:bg-th-hover hover:text-th-text transition-all duration-150">
            <KeyRound size={14} strokeWidth={1.8} className="flex-shrink-0" /><span>修改密碼</span>
          </button>
        )}
        <button onClick={toggleTheme}
          className="flex items-center gap-3 w-full px-3 py-2 rounded-xl text-[13px] font-medium text-th-text-2 hover:bg-th-hover hover:text-th-text transition-all duration-150">
          {theme === 'dark' ? <Sun size={14} strokeWidth={1.8} className="flex-shrink-0" /> : <Moon size={14} strokeWidth={1.8} className="flex-shrink-0" />}
          <span>{theme === 'dark' ? '明亮模式' : '深色模式'}</span>
        </button>
        <button onClick={handleLogout}
          className="flex items-center gap-3 w-full px-3 py-2 rounded-xl text-[13px] font-medium text-th-text-3 hover:text-rose-500 hover:bg-rose-500/10 transition-all duration-150">
          <LogOut size={14} strokeWidth={1.8} className="flex-shrink-0" /><span>登出</span>
        </button>
      </div>

      {pwModal && <ChangePasswordModal onClose={() => setPwModal(false)} />}
    </div>
  )
}

// ── NavBar（導出） ────────────────────────────────────────────
export function NavBar() {
  const { apiConnected, theme, toggleTheme } = useApp()
  const { member } = useAuth()
  const location = useLocation()
  const [mobileOpen, setMobileOpen] = useState(false)

  const isChat = location.pathname === '/chat'

  const barItems = filterNavGroups(
    NAV_GROUPS.slice(0, 1),
    member?.menuPermissions ?? [],
    member?.is_admin === true,
  ).flatMap(g => flattenNavChildren(g.children).filter(n => n.bar !== false))

  return (
    <>
      {/* Desktop sidebar */}
      <aside className="hidden md:flex flex-col w-60 bg-th-surface border-r border-th-border fixed inset-y-0 left-0 z-30 dark:shadow-nav-dark shadow-nav">
        <SidebarContent />
      </aside>

      {/* Mobile backdrop */}
      {mobileOpen && (
        <div className="md:hidden fixed inset-0 z-40 bg-black/60 backdrop-blur-sm" onClick={() => setMobileOpen(false)} />
      )}

      {/* Mobile drawer */}
      <aside className={clsx(
        'md:hidden fixed inset-y-0 left-0 z-50 w-[280px] bg-th-surface border-r border-th-border',
        'transition-transform duration-300 ease-in-out',
        mobileOpen ? 'translate-x-0 shadow-2xl' : '-translate-x-full',
      )}>
        <button onClick={() => setMobileOpen(false)}
          className="absolute top-3.5 right-3.5 z-10 p-1.5 rounded-lg text-th-text-3 hover:text-th-text hover:bg-th-hover transition-all">
          <X size={15} strokeWidth={2} />
        </button>
        <SidebarContent onNavigate={() => setMobileOpen(false)} />
      </aside>

      {/* Mobile top bar */}
      <div className="md:hidden fixed top-0 inset-x-0 z-30 bg-th-surface/95 backdrop-blur-md border-b border-th-border px-3 h-12 flex items-center gap-3 shadow-card">
        <button onClick={() => setMobileOpen(true)}
          className="p-2 rounded-xl text-th-text-2 hover:bg-th-hover active:scale-95 transition-all">
          <Menu size={18} strokeWidth={1.8} />
        </button>
        <div className="flex items-center gap-2 flex-1">
          <div className="w-6 h-6 rounded-lg bg-gradient-to-br from-th-primary to-[var(--th-accent)] flex items-center justify-center shadow-glow-sm flex-shrink-0">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 2L2 7l10 5 10-5-10-5z"/>
              <path d="M2 17l10 5 10-5"/>
              <path d="M2 12l10 5 10-5"/>
            </svg>
          </div>
          <span className="font-bold text-sm text-th-text tracking-[0.08em] font-mono">AGENT BOT</span>
          <span className={clsx(
            'h-1.5 w-1.5 rounded-full transition-colors flex-shrink-0',
            apiConnected ? 'bg-emerald-500 animate-pulse-online' : 'bg-th-text-3',
          )} />
        </div>
        <button onClick={toggleTheme}
          className="p-2 rounded-xl text-th-text-2 hover:bg-th-hover active:scale-95 transition-all">
          {theme === 'dark' ? <Sun size={16} strokeWidth={1.8} /> : <Moon size={16} strokeWidth={1.8} />}
        </button>
      </div>

      {/* Mobile bottom tab bar */}
      {!isChat && barItems.length > 0 && (
        <nav className="md:hidden fixed bottom-0 inset-x-0 bg-th-surface/95 backdrop-blur-md border-t border-th-border z-30 flex pb-[env(safe-area-inset-bottom)]">
          {barItems.map(({ to, icon: Icon, label }) => (
            <NavLink key={to} to={to} end={to === '/'}
              className="flex-1 relative flex flex-col items-center justify-center">
              {({ isActive }) => (
                <>
                  {isActive && (
                    <span className="absolute top-0 left-1/2 -translate-x-1/2 w-8 h-[2px] bg-th-primary rounded-b-full shadow-glow-sm" />
                  )}
                  <span className={clsx(
                    'flex flex-col items-center justify-center py-2.5 gap-1 text-[10px] leading-tight font-semibold tracking-wider transition-all duration-150 w-full',
                    isActive ? 'text-th-primary' : 'text-th-text-3',
                  )}>
                    <Icon size={18} strokeWidth={isActive ? 2.2 : 1.6} />
                    <span>{label}</span>
                  </span>
                </>
              )}
            </NavLink>
          ))}
        </nav>
      )}
    </>
  )
}
