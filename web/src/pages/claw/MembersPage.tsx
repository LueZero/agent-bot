/**
 * MembersPage.tsx
 * Admin only：會員管理 + RBAC 權限群組管理
 */
import { useState, useEffect, useCallback } from 'react'
import { UserPlus, Pencil, X, Check, ChevronDown, Users, Shield, Plus, Trash2 } from 'lucide-react'
import { useAuth } from '../../context/AuthContext'
import { ProtectedRoute } from '../../components/ProtectedRoute'
import { NAV_GROUPS as NAV_GROUP_DEFS, ALL_MENU_KEYS, isNavItem, flattenNavChildren } from '../../nav'

// ── Types ─────────────────────────────────────────────────────────────────────

interface Member {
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
}

interface MemberGroup {
  id: string
  name: string
  description: string | null
  member_count: number
  created_at: string
}

interface PagePerm {
  menuKey: string
  allowed: boolean
}

interface AgentPerm {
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

interface GroupDetail extends MemberGroup {
  members: { id: string; username: string; display_name: string }[]
  pagePermissions: PagePerm[]
  agentPermissions: AgentPerm[]
}

interface GroupInfo {
  folder: string
  name: string
}

// ── API helpers ───────────────────────────────────────────────────────────────

function getBase() {
  // nanoclaw-pi-web: /api proxy → localhost:9000 (nanoclaw-pi-api)
  return ''
}

function authHeaders(token: string) {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
}

async function apiReq<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${getBase()}${path}`, {
    ...init,
    headers: { ...authHeaders(token), ...(init?.headers ?? {}) },
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText })) as { error?: string }
    throw new Error(err.error ?? res.statusText)
  }
  return res.json() as Promise<T>
}

// ── Modal: 建立/編輯 會員 ─────────────────────────────────────────────────────

function MemberModal({
  member,
  token,
  onClose,
  onSaved,
}: {
  member?: Member
  token: string
  onClose: () => void
  onSaved: () => void
}) {
  const isEdit = !!member
  const [form, setForm] = useState({
    username: member?.username ?? '',
    displayName: member?.display_name ?? '',
    email: member?.email ?? '',
    password: '',
    authSource: member?.auth_source ?? 'manual',
    isAdmin: member?.is_admin ?? false,
    isActive: member ? member.is_active : true,
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleSave = async () => {
    setError(null)
    setSaving(true)
    try {
      if (isEdit) {
        await apiReq(token, `/api/members/${member!.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ isAdmin: form.isAdmin, isActive: form.isActive }),
        })
      } else {
        await apiReq(token, '/api/members', {
          method: 'POST',
          body: JSON.stringify({
            username: form.username.trim(),
            displayName: form.displayName.trim(),
            email: form.email || undefined,
            password: form.password || undefined,
            authSource: form.authSource,
            isAdmin: form.isAdmin,
          }),
        })
      }
      onSaved()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 p-4 animate-fade-in">
      <div className="bg-th-surface border border-th-border rounded-2xl w-full max-w-md shadow-elevation-1 animate-scale-in">
        <div className="flex items-center justify-between px-5 py-4 border-b border-th-border">
          <div className="flex items-center gap-2">
            <span className="w-[3px] h-4 rounded-sm bg-th-primary shadow-glow-sm" />
            <h3 className="font-semibold text-th-text text-sm tracking-tight">{isEdit ? '編輯會員' : '新增會員'}</h3>
          </div>
          <button onClick={onClose} className="p-1 rounded-md text-th-text-3 hover:text-th-text hover:bg-th-hover transition-all">
            <X size={15} />
          </button>
        </div>

        <div className="p-4 space-y-3">
          {!isEdit && (
            <>
              <Field label="帳號">
                <input
                  value={form.username}
                  onChange={e => setForm(f => ({ ...f, username: e.target.value }))}
                  placeholder="AD 帳號或手動帳號"
                  className={inputCls}
                />
              </Field>
              <Field label="顯示名稱">
                <input
                  value={form.displayName}
                  onChange={e => setForm(f => ({ ...f, displayName: e.target.value }))}
                  className={inputCls}
                />
              </Field>
              <Field label="信箱（選填）">
                <input
                  type="email"
                  value={form.email}
                  onChange={e => setForm(f => ({ ...f, email: e.target.value }))}
                  className={inputCls}
                />
              </Field>
              <Field label="認證來源">
                <select
                  value={form.authSource}
                  onChange={e => setForm(f => ({ ...f, authSource: e.target.value as 'ad' | 'manual' }))}
                  className={inputCls}
                >
                  <option value="manual">手動</option>
                  <option value="ad">AD</option>
                </select>
              </Field>
              {form.authSource === 'manual' && (
                <Field label="初始密碼">
                  <input
                    type="password"
                    value={form.password}
                    onChange={e => setForm(f => ({ ...f, password: e.target.value }))}
                    placeholder="至少 8 個字元"
                    className={inputCls}
                  />
                </Field>
              )}
            </>
          )}

          <label className="flex items-center gap-2 text-sm text-th-text cursor-pointer">
            <input
              type="checkbox"
              checked={form.isAdmin}
              onChange={e => setForm(f => ({ ...f, isAdmin: e.target.checked }))}
              className="rounded"
            />
            管理員 (Admin)
          </label>

          {isEdit && (
            <label className="flex items-center gap-2 text-sm text-th-text cursor-pointer">
              <input
                type="checkbox"
                checked={form.isActive}
                onChange={e => setForm(f => ({ ...f, isActive: e.target.checked }))}
                className="rounded"
              />
              帳號啟用中
            </label>
          )}

          {error && (
            <div className="flex items-center gap-2 text-sm text-red-500 bg-red-500/8 border border-red-500/20 rounded-xl px-3 py-2.5">
              <span className="w-1.5 h-1.5 rounded-full bg-red-500 flex-shrink-0" />
              {error}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 px-5 py-4 border-t border-th-border">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm rounded-xl border border-th-border text-th-text-2 hover:text-th-text hover:bg-th-hover transition-all"
          >
            取消
          </button>
          <button
            onClick={handleSave}
            disabled={saving}
            className="px-4 py-2 text-sm rounded-xl bg-th-primary hover:bg-th-primary-2 text-white disabled:opacity-40 transition-all shadow-glow-sm"
          >
            {saving ? '儲存中…' : '儲存'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Modal: 建立/編輯 權限群組 ──────────────────────────────────────────────────

function GroupModal({
  group,
  token,
  onClose,
  onSaved,
}: {
  group?: MemberGroup
  token: string
  onClose: () => void
  onSaved: () => void
}) {
  const isEdit = !!group
  const [name, setName] = useState(group?.name ?? '')
  const [description, setDescription] = useState(group?.description ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleSave = async () => {
    if (!name.trim()) { setError('名稱為必填'); return }
    setSaving(true); setError(null)
    try {
      if (isEdit) {
        await apiReq(token, `/api/member-groups/${group!.id}`, {
          method: 'PUT',
          body: JSON.stringify({ name: name.trim(), description: description || undefined }),
        })
      } else {
        await apiReq(token, '/api/member-groups', {
          method: 'POST',
          body: JSON.stringify({ name: name.trim(), description: description || undefined }),
        })
      }
      onSaved(); onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed')
    } finally { setSaving(false) }
  }

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 p-4 animate-fade-in">
      <div className="bg-th-surface border border-th-border rounded-2xl w-full max-w-sm shadow-elevation-1 animate-scale-in">
        <div className="flex items-center justify-between px-5 py-4 border-b border-th-border">
          <div className="flex items-center gap-2">
            <span className="w-[3px] h-4 rounded-sm bg-th-primary shadow-glow-sm" />
            <h3 className="font-semibold text-th-text text-sm tracking-tight">{isEdit ? '編輯群組' : '新增權限群組'}</h3>
          </div>
          <button onClick={onClose} className="p-1 rounded-md text-th-text-3 hover:text-th-text hover:bg-th-hover transition-all"><X size={15} /></button>
        </div>
        <div className="px-5 py-4 space-y-4">
          <Field label="群組名稱">
            <input value={name} onChange={e => setName(e.target.value)} className={inputCls} />
          </Field>
          <Field label="說明（選填）">
            <input value={description} onChange={e => setDescription(e.target.value)} className={inputCls} />
          </Field>
          {error && (
            <div className="flex items-center gap-2 text-sm text-red-500 bg-red-500/8 border border-red-500/20 rounded-xl px-3 py-2.5">
              <span className="w-1.5 h-1.5 rounded-full bg-red-500 flex-shrink-0" />
              {error}
            </div>
          )}
        </div>
        <div className="flex justify-end gap-2 px-5 py-4 border-t border-th-border">
          <button onClick={onClose} className="px-4 py-2 text-sm rounded-xl border border-th-border text-th-text-2 hover:text-th-text hover:bg-th-hover transition-all">取消</button>
          <button onClick={handleSave} disabled={saving} className="px-4 py-2 text-sm rounded-xl bg-th-primary hover:bg-th-primary-2 text-white disabled:opacity-40 transition-all shadow-glow-sm">
            {saving ? '儲存中…' : '儲存'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Modal: 群組詳細設定（成員 + 頁面權限 + 代理人權限）─────────────────────────

type DetailTab = 'members' | 'pages' | 'agent'

interface PermState {
  canView: boolean
  canChat: boolean
  canUpload: boolean
  canSelectAgent: boolean
  canSwitchSession: boolean
  canViewHistory: boolean
  canSlashCmd: boolean
  canSchedule: boolean
}

const defaultPerm: PermState = {
  canView: false, canChat: false, canUpload: false,
  canSelectAgent: true, canSwitchSession: true, canViewHistory: true,
  canSlashCmd: false, canSchedule: false,
}

function GroupDetailModal({
  groupId,
  token,
  allMembers,
  agentGroups,
  onClose,
  onSaved,
}: {
  groupId: string
  token: string
  allMembers: Member[]
  agentGroups: GroupInfo[]
  onClose: () => void
  onSaved: () => void
}) {
  const [tab, setTab] = useState<DetailTab>('members')
  const [detail, setDetail] = useState<GroupDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // ── page perms state
  const [menuPerms, setMenuPerms] = useState<Record<string, boolean>>({})
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => {
    const m: Record<string, boolean> = {}
    NAV_GROUP_DEFS.forEach(g => { m[g.group] = true })
    return m
  })

  // ── agent perms state
  const [agentPerms, setAgentPerms] = useState<Record<string, PermState>>({})

  // ── add member
  const [addMemberId, setAddMemberId] = useState('')

  const loadDetail = useCallback(async () => {
    setLoading(true)
    try {
      const d = await apiReq<GroupDetail>(token, `/api/member-groups/${groupId}`)
      setDetail(d)

      // init page perms
      const mp: Record<string, boolean> = {}
      for (const mk of ALL_MENU_KEYS) mp[mk.menuKey] = false
      for (const pp of d.pagePermissions) mp[pp.menuKey] = pp.allowed
      setMenuPerms(mp)

      // init agent perms
      const ap: Record<string, PermState> = {}
      for (const g of agentGroups) {
        const p = d.agentPermissions.find(x => x.groupFolder === g.folder)
        ap[g.folder] = p
          ? { canView: p.canView, canChat: p.canChat, canUpload: p.canUpload,
              canSelectAgent: p.canSelectAgent, canSwitchSession: p.canSwitchSession,
              canViewHistory: p.canViewHistory, canSlashCmd: p.canSlashCmd,
              canSchedule: p.canSchedule }
          : { ...defaultPerm }
      }
      setAgentPerms(ap)
    } catch { /* ignore */ }
    setLoading(false)
  }, [groupId, token, agentGroups])

  useEffect(() => { void loadDetail() }, [loadDetail])

  // ── page perm helpers
  const toggleMenu = (key: string) =>
    setMenuPerms(prev => ({ ...prev, [key]: !prev[key] }))

  const toggleGroupAll = (groupName: string, checked: boolean) => {
    const group = NAV_GROUP_DEFS.find(g => g.group === groupName)
    const keys = group ? flattenNavChildren(group.children).filter(n => n.menuKey).map(n => n.menuKey!) : []
    setMenuPerms(prev => {
      const next = { ...prev }
      for (const k of keys) next[k] = checked
      return next
    })
  }

  const groupAllChecked = (groupName: string) => {
    const group = NAV_GROUP_DEFS.find(g => g.group === groupName)
    const keys = group ? flattenNavChildren(group.children).filter(n => n.menuKey).map(n => n.menuKey!) : []
    return keys.length > 0 && keys.every(k => menuPerms[k])
  }

  const groupPartial = (groupName: string) => {
    const group = NAV_GROUP_DEFS.find(g => g.group === groupName)
    const keys = group ? flattenNavChildren(group.children).filter(n => n.menuKey).map(n => n.menuKey!) : []
    const cnt = keys.filter(k => menuPerms[k]).length
    return cnt > 0 && cnt < keys.length
  }

  // ── agent perm helpers
  const toggleAgent = (folder: string, field: keyof PermState) => {
    setAgentPerms(prev => {
      const cur = prev[folder] ?? { ...defaultPerm }
      let next = { ...cur, [field]: !cur[field] }
      if (field === 'canView' && !next.canView) next = { ...defaultPerm }
      if (field !== 'canView' && next[field]) next.canView = true
      return { ...prev, [folder]: next }
    })
  }

  // ── member management
  const handleAddMember = async () => {
    if (!addMemberId) return
    setSaving(true); setError(null)
    try {
      await apiReq(token, `/api/member-groups/${groupId}/members`, {
        method: 'POST',
        body: JSON.stringify({ memberId: addMemberId }),
      })
      setAddMemberId('')
      await loadDetail()
      onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed')
    } finally { setSaving(false) }
  }

  const handleRemoveMember = async (mid: string) => {
    setSaving(true); setError(null)
    try {
      await apiReq(token, `/api/member-groups/${groupId}/members/${mid}`, { method: 'DELETE' })
      await loadDetail()
      onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed')
    } finally { setSaving(false) }
  }

  // ── save permissions
  const handleSavePerms = async () => {
    setSaving(true); setError(null)
    try {
      await Promise.all([
        apiReq(token, `/api/member-groups/${groupId}/page-permissions`, {
          method: 'PUT',
          body: JSON.stringify({
            pagePermissions: Object.entries(menuPerms).map(([menuKey, allowed]) => ({ menuKey, allowed })),
          }),
        }),
        apiReq(token, `/api/member-groups/${groupId}/agent-permissions`, {
          method: 'PUT',
          body: JSON.stringify({
            agentPermissions: Object.entries(agentPerms).map(([groupFolder, p]) => ({ groupFolder, ...p })),
          }),
        }),
      ])
      onSaved()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed')
    } finally { setSaving(false) }
  }

  const AGENT_COLS: { key: keyof PermState; short: string }[] = [
    { key: 'canView', short: '瀏覽' }, 
    { key: 'canChat', short: '對話' },
    { key: 'canUpload', short: '上傳' }, 
    { key: 'canSelectAgent', short: 'Agent' },
    { key: 'canSwitchSession', short: 'Session' }, 
    { key: 'canViewHistory', short: '歷史' },
    { key: 'canSlashCmd', short: '指令' },
    { key: 'canSchedule', short: '排程' },
  ]

  // members not in this group
  const availableMembers = allMembers.filter(
    m => !detail?.members.some(dm => dm.id === m.id),
  )

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
      <div className="bg-th-surface border border-th-border rounded-2xl w-full max-w-3xl shadow-elevation-1 max-h-[85vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-th-border flex-shrink-0">
          <div>
            <div className="flex items-center gap-2">
              <span className="w-[3px] h-4 rounded-sm bg-th-primary shadow-glow-sm" />
              <h3 className="font-semibold text-th-text text-sm tracking-tight">{detail?.name ?? '群組設定'}</h3>
            </div>
            {detail?.description && <p className="text-xs text-th-text-3 mt-0.5 pl-3">{detail.description}</p>}
          </div>
          <button onClick={onClose} className="p-1 rounded-md text-th-text-3 hover:text-th-text hover:bg-th-hover transition-all"><X size={15} /></button>
        </div>

        {/* Tabs */}
        <div className="flex border-b border-th-border flex-shrink-0">
          {([['members', '成員'], ['pages', '頁面存取'], ['agent', '代理人權限']] as const).map(([k, label]) => (
            <button
              key={k} onClick={() => setTab(k)}
              className={`flex-1 py-2.5 text-sm font-medium transition-colors ${
                tab === k
                  ? 'text-th-primary border-b-2 border-th-primary'
                  : 'text-th-text-3 hover:text-th-text'
              }`}
            >{label}</button>
          ))}
        </div>

        {/* Content */}
        <div className="p-4 overflow-y-auto flex-1">
          {loading ? (
            <p className="text-sm text-th-text-3 text-center py-4">載入中…</p>
          ) : tab === 'members' ? (
            /* ── 成員管理 ──────────────────────────────── */
            <div className="space-y-3">
              {/* Add member */}
              <div className="flex gap-2">
                <select
                  value={addMemberId}
                  onChange={e => setAddMemberId(e.target.value)}
                  className={inputCls + ' flex-1'}
                >
                  <option value="">選擇要加入的會員…</option>
                  {availableMembers.map(m => (
                    <option key={m.id} value={m.id}>{m.display_name} ({m.username})</option>
                  ))}
                </select>
                <button
                  onClick={handleAddMember}
                  disabled={!addMemberId || saving}
                  className="px-3 py-2 text-sm rounded-xl bg-th-primary hover:bg-th-primary-2 text-white disabled:opacity-40 flex items-center gap-1.5 shadow-glow-sm transition-all"
                >
                  <Plus size={14} /> 加入
                </button>
              </div>

              {/* Member list */}
              <div className="rounded-lg border border-th-border bg-th-surface divide-y divide-th-border/60">
                {detail?.members.map(m => (
                  <div key={m.id} className="flex items-center justify-between px-3 py-2.5 hover:bg-th-hover transition-colors">
                    <div>
                      <p className="text-sm text-th-text font-medium">{m.display_name}</p>
                      <p className="text-xs text-th-text-3">{m.username}</p>
                    </div>
                    <button
                      onClick={() => handleRemoveMember(m.id)}
                      disabled={saving}
                      className="p-1.5 rounded-lg hover:bg-red-500/10 text-th-text-3 hover:text-red-400 disabled:opacity-50"
                      title="移除"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
                {(!detail?.members || detail.members.length === 0) && (
                  <p className="text-sm text-th-text-3 text-center py-4">尚無成員</p>
                )}
              </div>
            </div>
          ) : tab === 'pages' ? (
            /* ── 頁面存取（樹狀結構）──────────────────── */
            <div className="space-y-2">
              {NAV_GROUP_DEFS.map(ng => {
                const allItems = flattenNavChildren(ng.children).filter(n => n.menuKey)
                if (allItems.length === 0) return null
                const isOpen = expanded[ng.group] !== false
                const allCk = groupAllChecked(ng.group)
                const partial = groupPartial(ng.group)
                const checkedCnt = allItems.filter(n => menuPerms[n.menuKey!]).length

                return (
                  <div key={ng.group} className="rounded-lg border border-th-border bg-th-surface overflow-hidden">
                    <div className="flex items-center gap-2 px-3 py-2.5 bg-th-subtle hover:bg-th-hover transition-colors">
                      <button
                        onClick={() => setExpanded(prev => ({ ...prev, [ng.group]: !isOpen }))}
                        className="text-th-text-3 hover:text-th-text"
                      >
                        <ChevronDown size={14} className={`transition-transform duration-150 ${isOpen ? '' : '-rotate-90'}`} />
                      </button>
                      <TriCheckbox checked={allCk} partial={partial} onChange={() => toggleGroupAll(ng.group, !allCk)} />
                      <span className="text-xs font-bold uppercase tracking-wider text-th-text">{ng.group}</span>
                      <span className="text-[10px] text-th-text-3 ml-auto tabular-nums">{checkedCnt}/{allItems.length}</span>
                    </div>
                    {isOpen && (
                      <div className="divide-y divide-th-border/50">
                        {ng.children.map(child => {
                          if (isNavItem(child)) {
                            if (!child.menuKey) return null
                            return (
                              <label key={child.menuKey}
                                className="grid grid-cols-[1.25rem_1rem_1fr_auto] items-center gap-x-3 pl-10 pr-3 py-2 hover:bg-th-hover cursor-pointer transition-colors"
                              >
                                <Checkbox checked={menuPerms[child.menuKey] ?? false} onChange={() => toggleMenu(child.menuKey!)} />
                                <child.icon size={14} className="text-th-text-3" />
                                <span className="text-sm text-th-text truncate">{child.label}</span>
                                <span className="text-[10px] text-th-text-3 font-mono opacity-60 text-right">{child.menuKey}</span>
                              </label>
                            )
                          }
                          // NavSubGroupDef — 子群組
                          const subItems = child.children.filter(n => n.menuKey)
                          if (subItems.length === 0) return null
                          return (
                            <div key={child.group}>
                              <div className="pl-10 pr-3 py-1.5 bg-th-hover/30 border-t border-th-border/40 text-[10px] font-semibold text-th-text-3 uppercase tracking-wider">
                                {child.group}
                              </div>
                              {subItems.map(n => (
                                <label key={n.menuKey}
                                  className="grid grid-cols-[1.25rem_1rem_1fr_auto] items-center gap-x-3 pl-14 pr-3 py-2 hover:bg-th-hover cursor-pointer transition-colors"
                                >
                                  <Checkbox checked={menuPerms[n.menuKey!] ?? false} onChange={() => toggleMenu(n.menuKey!)} />
                                  <n.icon size={14} className="text-th-text-3" />
                                  <span className="text-sm text-th-text truncate">{n.label}</span>
                                  <span className="text-[10px] text-th-text-3 font-mono opacity-60 text-right">{n.menuKey}</span>
                                </label>
                              ))}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })}
              <p className="text-xs text-th-text-3 mt-2">※ Admin 不受頁面權限限制。成員的最終權限 = 所有群組權限的聯集。</p>
            </div>
          ) : (
            /* ── 代理人權限矩陣 ───────────────────────── */
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-th-text-3 text-[10px] font-bold uppercase tracking-[0.1em] font-mono">
                      <th className="text-left pb-2.5 pr-2 sticky left-0 bg-th-surface">群組</th>
                      {AGENT_COLS.map(c => (
                        <th key={c.key} className="text-center pb-2.5 px-1.5 whitespace-nowrap">{c.short}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-th-border">
                    {agentGroups.map(g => {
                      const p = agentPerms[g.folder] ?? { ...defaultPerm }
                      return (
                        <tr key={g.folder}>
                          <td className="py-2 pr-2 text-th-text whitespace-nowrap sticky left-0 bg-th-surface">{g.name}</td>
                          {AGENT_COLS.map(c => (
                            <td key={c.key} className="text-center py-2 px-1">
                              <Checkbox checked={p[c.key]} onChange={() => toggleAgent(g.folder, c.key)} />
                            </td>
                          ))}
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <p className="text-xs text-th-text-3 mt-3">
                ※ 取消「瀏覽」會清除該群組所有權限 ／ 勾選子權限會自動開啟「瀏覽」
              </p>
            </>
          )}

          {error && (
            <div className="flex items-center gap-2 text-sm text-red-500 bg-red-500/8 border border-red-500/20 rounded-xl px-3 py-2.5 mt-2">
              <span className="w-1.5 h-1.5 rounded-full bg-red-500 flex-shrink-0" />
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex justify-end gap-2 px-5 py-4 border-t border-th-border flex-shrink-0">
          <button onClick={onClose} className="px-4 py-2 text-sm rounded-xl border border-th-border text-th-text-2 hover:text-th-text hover:bg-th-hover transition-all">取消</button>
          {tab !== 'members' && (
            <button onClick={handleSavePerms} disabled={saving || loading}
              className="px-4 py-2 text-sm rounded-xl bg-th-primary hover:bg-th-primary-2 text-white disabled:opacity-40 shadow-glow-sm transition-all">
              {saving ? '儲存中…' : '儲存權限'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

// ── Small helpers ─────────────────────────────────────────────────────────────

const inputCls =
  'w-full px-3 py-2.5 rounded-xl border border-th-border bg-th-subtle text-th-text text-sm focus:outline-none focus:ring-2 focus:ring-th-primary/30 focus:border-th-primary transition-all duration-150 placeholder:text-th-text-3'

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-[11px] font-bold uppercase tracking-[0.12em] text-th-text-3 mb-1.5">{label}</label>
      {children}
    </div>
  )
}

function Checkbox({
  checked,
  disabled,
  onChange,
  title,
}: {
  checked: boolean
  disabled?: boolean
  onChange: () => void
  title?: string
}) {
  return (
    <button
      type="button"
      onClick={disabled ? undefined : onChange}
      title={title}
      className={`w-5 h-5 rounded-md border flex items-center justify-center mx-auto transition-all duration-150
        ${disabled ? 'opacity-30 cursor-not-allowed' : 'cursor-pointer'}
        ${checked
          ? 'bg-th-primary border-th-primary shadow-glow-sm'
          : 'border-th-border bg-th-subtle hover:border-th-primary/60 hover:bg-th-primary/8'}`}
    >
      {checked && <Check size={11} className="text-white" strokeWidth={3} />}
    </button>
  )
}

function TriCheckbox({
  checked,
  partial,
  onChange,
}: {
  checked: boolean
  partial: boolean
  onChange: () => void
}) {
  return (
    <button
      type="button"
      onClick={onChange}
      className={`w-5 h-5 rounded-md border flex items-center justify-center transition-all duration-150 cursor-pointer
        ${checked
          ? 'bg-th-primary border-th-primary shadow-glow-sm'
          : partial
          ? 'bg-th-primary/30 border-th-primary/60'
          : 'border-th-border bg-th-subtle hover:border-th-primary/60'}`}
    >
      {checked && <Check size={11} className="text-white" strokeWidth={3} />}
      {!checked && partial && <span className="block w-2.5 h-0.5 bg-white rounded-full" />}
    </button>
  )
}

// ── Main Page ─────────────────────────────────────────────────────────────────

type MainTab = 'members' | 'groups'

export default function MembersPage() {
  return (
    <ProtectedRoute adminOnly>
      <MembersContent />
    </ProtectedRoute>
  )
}

function MembersContent() {
  const { token } = useAuth()
  const [mainTab, setMainTab] = useState<MainTab>('members')
  const [members, setMembers] = useState<Member[]>([])
  const [total, setTotal] = useState(0)
  const [memberGroups, setMemberGroups] = useState<MemberGroup[]>([])
  const [agentGroups, setAgentGroups] = useState<GroupInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')

  const [createMemberModal, setCreateMemberModal] = useState(false)
  const [editTarget, setEditTarget] = useState<Member | null>(null)

  const [createGroupModal, setCreateGroupModal] = useState(false)
  const [editGroupTarget, setEditGroupTarget] = useState<MemberGroup | null>(null)
  const [groupDetailId, setGroupDetailId] = useState<string | null>(null)

  const loadMembers = useCallback(async () => {
    if (!token) return
    setLoading(true)
    try {
      const data = await apiReq<{ items: Member[]; total: number }>(token, '/api/members?limit=200')
      setMembers(data.items)
      setTotal(data.total)
    } catch { /* ignore */ }
    setLoading(false)
  }, [token])

  const loadMemberGroups = useCallback(async () => {
    if (!token) return
    try {
      const data = await apiReq<MemberGroup[]>(token, '/api/member-groups')
      setMemberGroups(data)
    } catch { /* ignore */ }
  }, [token])

  const loadAgentGroups = useCallback(async () => {
    if (!token) return
    try {
      // pi-web: 用 orchestrator 的 agents 清單取代 groups
      const agents = await fetch('/api/orchestration/api/agents', {
        headers: authHeaders(token),
      }).then(r => r.json()) as Array<{ id: string; name: string }>
      setAgentGroups(agents.map(a => ({ folder: a.id, name: a.name })))
    } catch { /* ignore */ }
  }, [token])

  useEffect(() => {
    void loadMembers()
    void loadMemberGroups()
    void loadAgentGroups()
  }, [loadMembers, loadMemberGroups, loadAgentGroups])

  const handleDeleteGroup = async (g: MemberGroup) => {
    if (!token) return
    if (!confirm(`確定要刪除群組「${g.name}」？此操作無法復原。`)) return
    try {
      await apiReq(token, `/api/member-groups/${g.id}`, { method: 'DELETE' })
      void loadMemberGroups()
    } catch { /* ignore */ }
  }

  const filtered = members.filter(
    m =>
      m.username.includes(search.toLowerCase()) ||
      m.display_name.includes(search),
  )

  if (!token) return null

  return (
    <div className="p-3 sm:p-4 md:p-6 lg:p-8 max-w-12xl">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <h1 className="text-lg sm:text-xl font-bold text-th-text">會員管理</h1>
      </div>

      {/* Main Tabs */}
      <div className="flex border-b border-th-border mb-4">
        {([['members', '會員列表', Users], ['groups', '權限群組', Shield]] as const).map(([k, label, Icon]) => (
          <button
            key={k}
            onClick={() => setMainTab(k)}
            className={`flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium transition-colors ${
              mainTab === k ? 'text-th-primary border-b-2 border-th-primary' : 'text-th-text-3 hover:text-th-text'
            }`}
          >
            <Icon size={15} /> {label}
          </button>
        ))}
      </div>

      {mainTab === 'members' ? (
        /* ── 會員列表 Tab ──────────────────────────── */
        <>
          <div className="flex items-center justify-between mb-4">
            <p className="text-xs text-th-text-3">共 {total} 位會員</p>
            <button
              onClick={() => setCreateMemberModal(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-xl bg-th-primary hover:bg-th-primary-2 text-white shadow-glow-sm transition-all"
            >
              <UserPlus size={15} /> 新增會員
            </button>
          </div>

          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="搜尋帳號或姓名…"
            className="w-full mb-4 px-3 py-2.5 rounded-xl border border-th-border bg-th-subtle text-th-text placeholder:text-th-text-3 text-sm focus:outline-none focus:ring-2 focus:ring-th-primary/30 focus:border-th-primary transition-all"
          />

          {loading ? (
            <p className="text-sm text-th-text-3 text-center py-10">載入中…</p>
          ) : (
            <>
              {/* ── Desktop: Table ── */}
              <div className="hidden sm:block overflow-x-auto rounded-xl border border-th-border bg-th-surface">
                <table className="w-full text-sm">
                  <thead className="bg-th-surface-2">
                    <tr className="text-th-text-3 text-[11px] font-bold uppercase tracking-[0.1em] font-mono">
                      <th className="text-left px-4 py-3">帳號 / 姓名</th>
                      <th className="text-left px-4 py-3 hidden lg:table-cell">部門</th>
                      <th className="text-left px-4 py-3">身份</th>
                      <th className="text-center px-4 py-3">狀態</th>
                      <th className="text-center px-4 py-3 hidden md:table-cell">來源</th>
                      <th className="text-right px-4 py-3">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-th-border/60">
                    {filtered.map(m => (
                      <tr key={m.id} className="hover:bg-th-hover transition-colors group">
                        <td className="px-4 py-3">
                          <p className="font-medium text-th-text">{m.display_name}</p>
                          <p className="text-xs text-th-text-3">{m.username}</p>
                        </td>
                        <td className="px-4 py-3 text-th-text-3 hidden lg:table-cell">
                          {m.department ?? '—'}
                        </td>
                        <td className="px-4 py-3">
                          <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${
                            m.is_admin ? 'bg-red-500/20 text-red-400' : 'bg-blue-500/20 text-blue-400'
                          }`}>
                            {m.is_admin ? 'Admin' : 'Member'}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-center">
                          <span className={`text-xs ${m.is_active ? 'text-green-400' : 'text-red-400'}`}>
                            {m.is_active ? '啟用' : '停用'}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-center text-xs text-th-text-3 hidden md:table-cell">
                          {m.auth_source === 'ad' ? 'AD' : '手動'}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center justify-end gap-1">
                            <button
                              onClick={() => setEditTarget(m)}
                              className="p-1.5 rounded-lg hover:bg-th-border text-th-text-3 hover:text-th-text"
                              title="編輯"
                            >
                              <Pencil size={14} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                    {filtered.length === 0 && (
                      <tr>
                        <td colSpan={6} className="text-center text-th-text-3 py-8 text-sm">
                          {search ? '找不到符合的會員' : '尚無會員'}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              {/* ── Mobile: Card layout ── */}
              <div className="sm:hidden space-y-2">
                {filtered.map(m => (
                  <div
                    key={m.id}
                    className="rounded-xl border border-th-border bg-th-surface p-3 flex items-center gap-3 hover:bg-th-hover transition-colors"
                  >
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <p className="font-medium text-th-text text-sm truncate">{m.display_name}</p>
                        <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-medium flex-shrink-0 ${
                          m.is_admin ? 'bg-red-500/20 text-red-400' : 'bg-blue-500/20 text-blue-400'
                        }`}>
                          {m.is_admin ? 'Admin' : 'Member'}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 mt-0.5">
                        <p className="text-xs text-th-text-3 truncate">{m.username}</p>
                        <span className={`text-[10px] ${m.is_active ? 'text-green-400' : 'text-red-400'}`}>
                          {m.is_active ? '啟用' : '停用'}
                        </span>
                        <span className="text-[10px] text-th-text-3">
                          {m.auth_source === 'ad' ? 'AD' : '手動'}
                        </span>
                      </div>
                    </div>
                    <button
                      onClick={() => setEditTarget(m)}
                      className="p-2 rounded-lg hover:bg-th-border text-th-text-3 hover:text-th-text flex-shrink-0"
                      title="編輯"
                    >
                      <Pencil size={14} />
                    </button>
                  </div>
                ))}
                {filtered.length === 0 && (
                  <p className="text-center text-th-text-3 py-8 text-sm">
                    {search ? '找不到符合的會員' : '尚無會員'}
                  </p>
                )}
              </div>
            </>
          )}
        </>
      ) : (
        /* ── 權限群組 Tab ──────────────────────────── */
        <>
          <div className="flex items-center justify-between mb-4">
            <p className="text-xs text-th-text-3">共 {memberGroups.length} 個權限群組</p>
            <button
              onClick={() => setCreateGroupModal(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-xl bg-th-primary hover:bg-th-primary-2 text-white shadow-glow-sm transition-all"
            >
              <Plus size={15} /> 新增群組
            </button>
          </div>

          <div className="space-y-2">
            {memberGroups.map(g => (
              <div
                key={g.id}
                className="flex items-center justify-between px-4 py-3 rounded-xl border border-th-border bg-th-surface hover:bg-th-hover transition-colors"
              >
                <div className="flex-1 min-w-0 cursor-pointer" onClick={() => setGroupDetailId(g.id)}>
                  <p className="font-medium text-th-text text-sm sm:text-base">{g.name}</p>
                  <p className="text-xs text-th-text-3 mt-0.5">
                    {g.description ?? ''}
                    {g.description ? ' · ' : ''}{g.member_count} 位成員
                  </p>
                </div>
                <div className="flex items-center gap-0.5 sm:gap-1 ml-2">
                  <button
                    onClick={() => setEditGroupTarget(g)}
                    className="p-1.5 rounded-lg hover:bg-th-border text-th-text-3 hover:text-th-text"
                    title="編輯名稱"
                  >
                    <Pencil size={14} />
                  </button>
                  <button
                    onClick={() => setGroupDetailId(g.id)}
                    className="p-1.5 rounded-lg hover:bg-th-border text-th-text-3 hover:text-th-text"
                    title="設定成員與權限"
                  >
                    <Shield size={14} />
                  </button>
                  <button
                    onClick={() => handleDeleteGroup(g)}
                    className="p-1.5 rounded-lg hover:bg-red-500/10 text-th-text-3 hover:text-red-400"
                    title="刪除群組"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))}
            {memberGroups.length === 0 && (
              <p className="text-sm text-th-text-3 text-center py-8">尚無權限群組，請點擊「新增群組」建立</p>
            )}
          </div>

          <div className="mt-4 p-3 rounded-lg bg-th-subtle border border-th-border/50">
            <p className="text-xs text-th-text-3">
              💡 使用者的最終權限 = 所有所屬群組權限的<strong>聯集 (UNION)</strong>。
              只要有任一群組給予某權限，使用者就擁有該權限。Admin 不受權限限制。
            </p>
          </div>
        </>
      )}

      {/* Modals */}
      {createMemberModal && (
        <MemberModal
          token={token}
          onClose={() => setCreateMemberModal(false)}
          onSaved={loadMembers}
        />
      )}
      {editTarget && (
        <MemberModal
          member={editTarget}
          token={token}
          onClose={() => setEditTarget(null)}
          onSaved={loadMembers}
        />
      )}
      {createGroupModal && (
        <GroupModal
          token={token}
          onClose={() => setCreateGroupModal(false)}
          onSaved={loadMemberGroups}
        />
      )}
      {editGroupTarget && (
        <GroupModal
          group={editGroupTarget}
          token={token}
          onClose={() => setEditGroupTarget(null)}
          onSaved={loadMemberGroups}
        />
      )}
      {groupDetailId && (
        <GroupDetailModal
          groupId={groupDetailId}
          token={token}
          allMembers={members}
          agentGroups={agentGroups}
          onClose={() => setGroupDetailId(null)}
          onSaved={loadMemberGroups}
        />
      )}
    </div>
  )
}
