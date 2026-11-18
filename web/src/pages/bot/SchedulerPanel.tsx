/**
 * SchedulerPanel — 排程任務管理面板
 * 嵌入 ChatPage 右側 drawer 中，依使用者權限顯示/建立任務
 */
import { useState, useEffect, useCallback } from 'react'
import {
  CalendarClock, Plus, Play, Pause, Trash2, RefreshCw,
  ChevronDown, ChevronRight, Eye, Zap, Loader2,
  CheckCircle2, XCircle, AlertTriangle, X, Clock,
} from 'lucide-react'
import { api, type PiTask, type PiTaskRun, type PiTaskCreateDto, type PiScheduleType } from '../../lib/api'
import type { MemberUser } from '../../context/AuthContext'
import clsx from 'clsx'

// ── 常數 ────────────────────────────────────────────────────────────────────

const STATUS_CLS: Record<string, string> = {
  active:    'bg-green-500/10 text-green-400 border border-green-500/30',
  pending:   'bg-yellow-500/10 text-yellow-400 border border-yellow-500/30',
  paused:    'bg-gray-500/10 text-gray-400 border border-gray-500/30',
  done:      'bg-blue-500/10 text-blue-400 border border-blue-500/30',
  cancelled: 'bg-red-500/10 text-red-400 border border-red-500/30',
}
const STATUS_LABEL: Record<string, string> = {
  active: '排程中', pending: '等待', paused: '暫停', done: '完成', cancelled: '取消',
}
const RUN_CLS: Record<string, string> = {
  queued: 'text-gray-400', running: 'text-blue-400', done: 'text-green-400',
  failed: 'text-red-400',  timeout: 'text-orange-400', aborted: 'text-gray-400',
}
const RUN_LABEL: Record<string, string> = {
  queued: '排隊', running: '執行中', done: '完成', failed: '失敗', timeout: '逾時', aborted: '中止',
}
const CRON_PRESETS = [
  { label: '每天 09:00',   cron: '0 9 * * *' },
  { label: '每天 18:00',   cron: '0 18 * * *' },
  { label: '每小時',        cron: '0 * * * *' },
  { label: '每週一 09:00', cron: '0 9 * * 1' },
]

function fmtDate(d?: string) {
  if (!d) return '—'
  return new Date(d).toLocaleString('zh-TW', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}
function fmtDur(s?: string, e?: string) {
  if (!s || !e) return ''
  const ms = new Date(e).getTime() - new Date(s).getTime()
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`
}

// ── RunDrawer ────────────────────────────────────────────────────────────────

function RunDrawer({ task, onClose }: { task: PiTask; onClose: () => void }) {
  const [runs, setRuns] = useState<PiTaskRun[]>([])
  const [loading, setLoading] = useState(true)
  const [expanded, setExpanded] = useState<string | null>(null)

  useEffect(() => {
    api.piScheduleTaskRuns(task.id).then(setRuns).finally(() => setLoading(false))
  }, [task.id])

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center justify-between px-4 py-3 border-b border-th-border">
        <div>
          <p className="text-xs font-semibold text-th-text">執行記錄</p>
          <p className="text-[11px] text-th-muted mt-0.5 truncate max-w-[240px]">{task.prompt.slice(0, 50)}</p>
        </div>
        <button onClick={onClose} className="text-th-text-3 hover:text-th-text text-lg leading-none">✕</button>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-1.5">
        {loading && <div className="flex justify-center py-8"><Loader2 size={18} className="animate-spin text-th-text-3" /></div>}
        {!loading && runs.length === 0 && <p className="text-center text-th-text-3 text-xs py-6">尚無執行記錄</p>}
        {runs.map(run => (
          <div key={run.id} className="rounded-lg border border-th-border bg-th-bg/50 overflow-hidden">
            <button
              className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-th-hover/50 transition-colors"
              onClick={() => setExpanded(p => p === run.id ? null : run.id)}
            >
              <span className={clsx('text-[10px] font-mono', RUN_CLS[run.status])}>{RUN_LABEL[run.status] ?? run.status}</span>
              <span className="text-[11px] text-th-text-3 flex-1">{fmtDate(run.triggeredAt)}</span>
              {run.startedAt && run.finishedAt && (
                <span className="text-[10px] text-th-text-3 font-mono">{fmtDur(run.startedAt, run.finishedAt)}</span>
              )}
              {expanded === run.id ? <ChevronDown size={11} className="text-th-text-3" /> : <ChevronRight size={11} className="text-th-text-3" />}
            </button>
            {expanded === run.id && (
              <div className="px-3 pb-2.5 border-t border-th-border/50 pt-2 space-y-1.5">
                {run.result && (
                  <pre className="text-[10px] text-th-text font-mono bg-th-bg rounded p-2 whitespace-pre-wrap max-h-32 overflow-y-auto">{run.result}</pre>
                )}
                {run.error && (
                  <pre className="text-[10px] text-red-400 font-mono bg-red-500/5 rounded p-2 whitespace-pre-wrap max-h-20 overflow-y-auto">{run.error}</pre>
                )}
                {run.sessionId && <p className="text-[10px] text-th-text-3 font-mono">Session: {run.sessionId}</p>}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

// ── CreateForm ────────────────────────────────────────────────────────────────

function CreateForm({
  defaultAgentId,
  onClose,
  onCreate,
}: {
  defaultAgentId: string
  onClose: () => void
  onCreate: (dto: PiTaskCreateDto) => Promise<void>
}) {
  const [agentId, setAgentId] = useState(defaultAgentId)
  const [prompt, setPrompt] = useState('')
  const [scheduleType, setScheduleType] = useState<PiScheduleType>('cron')
  const [scheduleCron, setScheduleCron] = useState('0 9 * * *')
  const [runAt, setRunAt] = useState('')
  const [maxRetry, setMaxRetry] = useState(0)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const handleSubmit = async () => {
    if (!agentId.trim() || !prompt.trim()) { setError('請填入 Agent ID 與任務指令'); return }
    if (scheduleType === 'cron' && !scheduleCron.trim()) { setError('請填入 Cron 表達式'); return }
    if (scheduleType === 'once' && !runAt) { setError('請選擇執行時間'); return }
    setSubmitting(true); setError('')
    try {
      await onCreate({
        agentId: agentId.trim(),
        prompt: prompt.trim(),
        scheduleType,
        scheduleCron: scheduleType === 'cron' ? scheduleCron.trim() : undefined,
        runAt: scheduleType === 'once' ? new Date(runAt).toISOString() : undefined,
        maxRetry,
      })
      onClose()
    } catch (e: any) { setError(e.message || '建立失敗') }
    finally { setSubmitting(false) }
  }

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center justify-between px-4 py-3 border-b border-th-border">
        <p className="text-xs font-semibold text-th-text flex items-center gap-1.5">
          <Plus size={13} className="text-blue-400" /> 建立排程任務
        </p>
        <button onClick={onClose} className="text-th-text-3 hover:text-th-text text-lg leading-none">✕</button>
      </div>

      <div className="flex-1 overflow-y-auto p-4 space-y-3">
        {/* Agent ID */}
        <div>
          <label className="block text-[11px] text-th-text-3 mb-1">Agent ID</label>
          <input type="text" value={agentId} onChange={e => setAgentId(e.target.value)}
            placeholder="main"
            className="w-full bg-th-bg border border-th-border rounded-lg px-2.5 py-1.5 text-xs text-th-text placeholder:text-th-text-3" />
        </div>

        {/* Prompt */}
        <div>
          <label className="block text-[11px] text-th-text-3 mb-1">任務指令</label>
          <textarea value={prompt} onChange={e => setPrompt(e.target.value)} rows={3}
            placeholder="請分析今日感測器數據並產出摘要..."
            className="w-full bg-th-bg border border-th-border rounded-lg px-2.5 py-1.5 text-xs text-th-text placeholder:text-th-text-3 resize-none" />
        </div>

        {/* Type */}
        <div>
          <label className="block text-[11px] text-th-text-3 mb-1">排程類型</label>
          <div className="flex gap-1.5">
            {(['cron', 'once', 'manual'] as PiScheduleType[]).map(t => (
              <button key={t} onClick={() => setScheduleType(t)}
                className={clsx('flex-1 py-1.5 rounded-lg text-[11px] border transition-colors',
                  scheduleType === t
                    ? 'bg-blue-600 text-white border-blue-500'
                    : 'bg-th-bg border-th-border text-th-text-3 hover:text-th-text')}>
                {t === 'cron' ? 'Cron' : t === 'once' ? '單次' : '手動'}
              </button>
            ))}
          </div>
        </div>

        {/* Cron */}
        {scheduleType === 'cron' && (
          <div>
            <label className="block text-[11px] text-th-text-3 mb-1">Cron 表達式</label>
            <div className="flex flex-wrap gap-1 mb-1.5">
              {CRON_PRESETS.map(p => (
                <button key={p.cron} onClick={() => setScheduleCron(p.cron)}
                  className={clsx('text-[10px] px-1.5 py-0.5 rounded border transition-colors',
                    scheduleCron === p.cron
                      ? 'bg-blue-600/20 border-blue-500/50 text-blue-400'
                      : 'bg-th-bg border-th-border text-th-text-3 hover:text-th-text')}>
                  {p.label}
                </button>
              ))}
            </div>
            <input type="text" value={scheduleCron} onChange={e => setScheduleCron(e.target.value)}
              className="w-full bg-th-bg border border-th-border rounded-lg px-2.5 py-1.5 text-xs font-mono text-th-text" />
          </div>
        )}

        {/* Once */}
        {scheduleType === 'once' && (
          <div>
            <label className="block text-[11px] text-th-text-3 mb-1">執行時間</label>
            <input type="datetime-local" value={runAt} onChange={e => setRunAt(e.target.value)}
              className="w-full bg-th-bg border border-th-border rounded-lg px-2.5 py-1.5 text-xs text-th-text" />
          </div>
        )}

        {/* Retry */}
        <div>
          <label className="block text-[11px] text-th-text-3 mb-1">最大重試次數</label>
          <input type="number" min={0} max={10} value={maxRetry} onChange={e => setMaxRetry(parseInt(e.target.value) || 0)}
            className="w-full bg-th-bg border border-th-border rounded-lg px-2.5 py-1.5 text-xs text-th-text" />
        </div>

        {error && <p className="text-[11px] text-red-400 bg-red-500/10 rounded px-2.5 py-1.5">{error}</p>}
      </div>

      <div className="flex gap-2 px-4 py-3 border-t border-th-border">
        <button onClick={onClose} className="flex-1 py-2 text-xs text-th-text-3 hover:text-th-text border border-th-border rounded-lg transition-colors">取消</button>
        <button onClick={handleSubmit} disabled={submitting}
          className="flex-1 py-2 text-xs bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5">
          {submitting ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />} 建立
        </button>
      </div>
    </div>
  )
}

// ── SchedulerPanel ────────────────────────────────────────────────────────────

interface Props {
  member: MemberUser | null
  selectedAgentId: string
  onClose: () => void
}

export default function SchedulerPanel({ member, selectedAgentId, onClose }: Props) {
  const [tasks, setTasks] = useState<PiTask[]>([])
  const [loading, setLoading] = useState(true)
  const [folders, setFolders] = useState<string[]>([])
  const [filterStatus, setFilterStatus] = useState('')
  const [drawerTask, setDrawerTask] = useState<PiTask | null>(null)
  const [showCreate, setShowCreate] = useState(false)
  const [toast, setToast] = useState<{ msg: string; type: 'ok' | 'err' } | null>(null)

  const showToast = (msg: string, type: 'ok' | 'err' = 'ok') => {
    setToast({ msg, type })
    setTimeout(() => setToast(null), 3500)
  }

  // 取得可排程 folder
  useEffect(() => {
    api.piSchedulableFolders().then(data => {
      setFolders(data)
    }).catch(() => {
      // fallback：從 member permissions 取
      const perms = member?.permissions ?? []
      setFolders(perms.filter((p: any) => p.canSchedule).map((p: any) => p.groupFolder))
    })
  }, [member])

  const loadTasks = useCallback(async () => {
    setLoading(true)
    try {
      const data = await api.piScheduleTasks()
      setTasks(data)
    } catch { /* ignore */ }
    finally { setLoading(false) }
  }, [])

  useEffect(() => { loadTasks() }, [loadTasks])

  const handleCreate = async (dto: PiTaskCreateDto) => {
    await api.piScheduleTaskCreate(dto)
    await loadTasks()
    showToast('任務已建立')
  }

  const handleStatusChange = async (id: string, status: 'active' | 'paused' | 'cancelled') => {
    try {
      await api.piScheduleTaskUpdateStatus(id, status)
      setTasks(prev => prev.map(t => t.id === id ? { ...t, status } : t))
    } catch (e: any) { showToast(e.message, 'err') }
  }

  const handleDelete = async (id: string) => {
    try {
      await api.piScheduleTaskDelete(id)
      setTasks(prev => prev.filter(t => t.id !== id))
      showToast('已刪除')
    } catch (e: any) { showToast(e.message, 'err') }
  }

  const handleTrigger = async (id: string) => {
    try {
      const { runId } = await api.piScheduleTaskTrigger(id)
      showToast(`已觸發 · ${runId.slice(0, 8)}`)
    } catch (e: any) { showToast(e.message, 'err') }
  }

  const isAdmin = member?.is_admin ?? false
  const canCreate = isAdmin || folders.length > 0
  const displayed = tasks.filter(t => !filterStatus || t.status === filterStatus)

  // 若正在顯示執行記錄或建立表單，切換到那個 sub-panel
  const subPanel = drawerTask
    ? <RunDrawer task={drawerTask} onClose={() => setDrawerTask(null)} />
    : showCreate
      ? <CreateForm

          defaultAgentId={selectedAgentId}
          onClose={() => setShowCreate(false)}
          onCreate={handleCreate}
        />
      : null

  return (
    <div
      className="fixed inset-y-0 right-0 z-40 flex"
      style={{ top: '3rem' }} // below navbar
    >
      {/* Backdrop */}
      <div className="flex-1 hidden md:block" onClick={onClose} />

      {/* Panel */}
      <div className="w-80 bg-th-surface border-l border-th-border flex flex-col h-full shadow-2xl">
        {subPanel ? subPanel : (
          <>
            {/* Header */}
            <div className="flex items-center justify-between px-4 py-3 border-b border-th-border">
              <h3 className="text-xs font-bold text-th-text flex items-center gap-1.5">
                <CalendarClock size={13} className="text-blue-400" /> 任務排程
              </h3>
              <div className="flex items-center gap-1">
                <button onClick={loadTasks} className="p-1 text-th-text-3 hover:text-th-text rounded transition-colors" title="重新整理">
                  <RefreshCw size={12} />
                </button>
                {canCreate && (
                  <button onClick={() => setShowCreate(true)}
                    className="flex items-center gap-1 px-2 py-1 bg-blue-600 hover:bg-blue-500 text-white text-[11px] rounded transition-colors">
                    <Plus size={11} /> 新增
                  </button>
                )}
                <button onClick={onClose} className="p-1 text-th-text-3 hover:text-th-text rounded transition-colors ml-1">
                  <X size={13} />
                </button>
              </div>
            </div>

            {/* 權限提示 */}
            {!isAdmin && folders.length === 0 && !loading && (
              <div className="mx-3 mt-2 flex items-center gap-1.5 text-[11px] text-yellow-400 bg-yellow-500/10 rounded-lg px-3 py-2">
                <AlertTriangle size={11} /> 無排程權限，請聯絡管理員
              </div>
            )}
            {!isAdmin && folders.length > 0 && (
              <div className="mx-3 mt-2 flex items-center gap-1.5 text-[10px] text-th-text-3 bg-th-bg rounded-lg px-2.5 py-1.5 flex-wrap">
                <CheckCircle2 size={10} className="text-green-400 flex-shrink-0" />
                可排程：{folders.map(f => <span key={f} className="ml-1 font-mono text-th-text">{f}</span>)}
              </div>
            )}

            {/* Status filters */}
            <div className="px-3 py-2 flex gap-1 flex-wrap border-b border-th-border">
              {(['', 'active', 'pending', 'paused', 'done', 'cancelled'] as const).map(s => (
                <button key={s} onClick={() => setFilterStatus(s)}
                  className={clsx('text-[10px] px-2 py-0.5 rounded-full border transition-colors',
                    filterStatus === s
                      ? 'bg-blue-600/20 border-blue-500/50 text-blue-400'
                      : 'bg-th-bg border-th-border text-th-text-3 hover:text-th-text')}>
                  {s === '' ? '全部' : STATUS_LABEL[s]}
                </button>
              ))}
            </div>

            {/* Toast */}
            {toast && (
              <div className={clsx('mx-3 mt-2 text-[11px] rounded-lg px-3 py-2 flex items-center gap-1.5',
                toast.type === 'ok'
                  ? 'bg-green-500/10 text-green-400 border border-green-500/20'
                  : 'bg-red-500/10 text-red-400 border border-red-500/20')}>
                {toast.type === 'ok' ? <CheckCircle2 size={11} /> : <XCircle size={11} />}
                {toast.msg}
              </div>
            )}

            {/* Task list */}
            <div className="flex-1 overflow-y-auto p-3 space-y-2">
              {loading && <div className="flex justify-center py-8"><Loader2 size={18} className="animate-spin text-th-text-3" /></div>}
              {!loading && displayed.length === 0 && (
                <div className="text-center py-10 text-th-text-3">
                  <CalendarClock size={28} className="mx-auto mb-2 opacity-25" />
                  <p className="text-xs">尚無排程任務</p>
                </div>
              )}
              {displayed.map(task => (
                <TaskItem
                  key={task.id}
                  task={task}
                  onStatusChange={handleStatusChange}
                  onDelete={handleDelete}
                  onTrigger={handleTrigger}
                  onViewRuns={setDrawerTask}
                />
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

// ── TaskItem ──────────────────────────────────────────────────────────────────

function TaskItem({ task, onStatusChange, onDelete, onTrigger, onViewRuns }: {
  task: PiTask
  onStatusChange: (id: string, s: 'active' | 'paused' | 'cancelled') => void
  onDelete: (id: string) => void
  onTrigger: (id: string) => void
  onViewRuns: (task: PiTask) => void
}) {
  const [confirming, setConfirming] = useState(false)

  return (
    <div className="rounded-xl border border-th-border bg-th-bg/60 p-3 space-y-1.5">
      <div className="flex items-start gap-2">
        <div className="flex-1 min-w-0">
          <div className="flex flex-wrap items-center gap-1 mb-1">
            <span className={clsx('text-[10px] px-1.5 py-0.5 rounded-full font-medium', STATUS_CLS[task.status])}>
              {STATUS_LABEL[task.status] ?? task.status}
            </span>
            <span className="text-[10px] bg-th-surface border border-th-border text-th-text-3 px-1.5 py-0.5 rounded-full font-mono">
              {task.agentId}
            </span>
            {task.scheduleType === 'cron' && task.scheduleCron && (
              <span className="text-[10px] text-th-text-3 font-mono flex items-center gap-0.5">
                <Clock size={9} />{task.scheduleCron}
              </span>
            )}
          </div>
          <p className="text-xs text-th-text line-clamp-2 leading-snug">{task.prompt}</p>
          <p className="text-[10px] text-th-text-3 mt-1">{task.ownerUserKey} · {fmtDate(task.createdAt)}</p>
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <button onClick={() => onViewRuns(task)} title="執行記錄"
            className="p-1 text-th-text-3 hover:text-blue-400 rounded transition-colors">
            <Eye size={13} />
          </button>
          <button onClick={() => onTrigger(task.id)} title="立即執行"
            disabled={task.status === 'cancelled'}
            className="p-1 text-th-text-3 hover:text-green-400 rounded transition-colors disabled:opacity-30">
            <Zap size={13} />
          </button>
          {(task.status === 'active' || task.status === 'pending') ? (
            <button onClick={() => onStatusChange(task.id, 'paused')} title="暫停"
              className="p-1 text-th-text-3 hover:text-yellow-400 rounded transition-colors">
              <Pause size={13} />
            </button>
          ) : task.status === 'paused' ? (
            <button onClick={() => onStatusChange(task.id, 'active')} title="恢復"
              className="p-1 text-th-text-3 hover:text-green-400 rounded transition-colors">
              <Play size={13} />
            </button>
          ) : null}
          {confirming ? (
            <>
              <button onClick={() => onDelete(task.id)} className="p-1 text-red-400 hover:text-red-300 rounded"><CheckCircle2 size={13} /></button>
              <button onClick={() => setConfirming(false)} className="p-1 text-th-text-3 hover:text-th-text rounded"><XCircle size={13} /></button>
            </>
          ) : (
            <button onClick={() => setConfirming(true)} title="刪除"
              className="p-1 text-th-text-3 hover:text-red-400 rounded transition-colors">
              <Trash2 size={13} />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
