import { useEffect, useState, useCallback, useRef } from 'react'
import { api, type AgentInfo, type ComposeServiceInfo, type ComposeEnv } from '../../lib/api'
import {
  Bot, Circle, Play, Square, RotateCcw, RefreshCw,
  ChevronDown, Trash2, Hammer, ChevronRight, Terminal,
} from 'lucide-react'
import clsx from 'clsx'

const POLL_INTERVAL = 5000

type ComposeAction = 'start' | 'stop' | 'down' | 'restart' | 'build'

const STATUS_CFG: Record<
  ComposeServiceInfo['status'],
  { label: string; dot: string; badgeCls: string }
> = {
  running:    { label: '運行中',  dot: 'fill-green-500',  badgeCls: 'bg-green-500/10 text-green-600 dark:text-green-400' },
  stopped:    { label: '已停止',  dot: 'fill-gray-400',   badgeCls: 'bg-th-subtle text-th-text-3' },
  exited:     { label: '已結束',  dot: 'fill-gray-400',   badgeCls: 'bg-th-subtle text-th-text-3' },
  restarting: { label: '重啟中',  dot: 'fill-yellow-400 animate-pulse', badgeCls: 'bg-yellow-500/10 text-yellow-600 dark:text-yellow-400' },
  paused:     { label: '已暫停',  dot: 'fill-yellow-400', badgeCls: 'bg-yellow-500/10 text-yellow-600 dark:text-yellow-400' },
  unknown:    { label: '未知',    dot: 'fill-th-text-3',  badgeCls: 'bg-th-subtle text-th-text-3' },
}

const ACTIONS: {
  id: ComposeAction
  label: string
  desc: string
  icon: React.ReactNode
  cls: string
  enableWhen: (svc?: ComposeServiceInfo) => boolean
}[] = [
  {
    id: 'start', label: 'Up', desc: 'docker compose up -d',
    icon: <Play size={14} />,
    cls: 'border-green-300 dark:border-green-700/50 text-green-700 dark:text-green-300 hover:bg-green-50 dark:hover:bg-green-900/20',
    enableWhen: (svc) => !!svc && svc.status !== 'running',
  },
  {
    id: 'build', label: 'Build & Up', desc: 'docker compose up -d --build',
    icon: <Hammer size={14} />,
    cls: 'border-blue-300 dark:border-blue-700/50 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-900/20',
    enableWhen: (svc) => !!svc,
  },
  {
    id: 'restart', label: 'Restart', desc: 'docker compose restart',
    icon: <RotateCcw size={14} />,
    cls: 'border-th-border-2 text-th-text-2 hover:bg-th-subtle',
    enableWhen: (svc) => svc?.status === 'running',
  },
  {
    id: 'stop', label: 'Stop', desc: 'docker compose stop',
    icon: <Square size={14} />,
    cls: 'border-orange-300 dark:border-orange-700/50 text-orange-600 dark:text-orange-400 hover:bg-orange-50 dark:hover:bg-orange-900/20',
    enableWhen: (svc) => svc?.status === 'running',
  },
  {
    id: 'down', label: 'Down', desc: 'docker compose stop + rm -f',
    icon: <Trash2 size={14} />,
    cls: 'border-red-300 dark:border-red-700/50 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20',
    enableWhen: (svc) => !!svc && svc.status !== 'stopped',
  },
]

export default function AgentsPage() {
  const [agents, setAgents]         = useState<AgentInfo[]>([])
  const [composeMap, setComposeMap] = useState<Record<string, ComposeServiceInfo>>({})
  const [env, setEnv]               = useState<ComposeEnv>('dev')
  const [loading, setLoading]       = useState(true)
  const [error, setError]           = useState<string | null>(null)
  const [composeError, setComposeError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [mobileView, setMobileView] = useState<'list' | 'detail'>('list')
  const [pending, setPending]       = useState<Record<string, boolean>>({})
  const [lastOutput, setLastOutput] = useState<Record<string, { action: string; out: string; ok: boolean; streaming?: boolean }>>({})
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const logRef   = useRef<HTMLPreElement>(null)

  useEffect(() => {
    api.agents()
      .then(data => { setAgents(data); if (data[0]) setSelectedId(`agent-${data[0].id}`) })
      .catch(e => setError(e instanceof Error ? e.message : '代理人載入失敗'))
      .finally(() => setLoading(false))
  }, [])

  const fetchCompose = useCallback(async () => {
    try {
      const result = await api.composeServices(env)
      const map: Record<string, ComposeServiceInfo> = {}
      for (const svc of result.services) map[svc.serviceId] = svc
      setComposeMap(map)
      setComposeError(null)
    } catch (e) {
      setComposeMap({})
      setComposeError(e instanceof Error ? e.message : '無法載入 Docker Compose 狀態')
    }
  }, [env])

  useEffect(() => {
    fetchCompose()
    timerRef.current = setInterval(fetchCompose, POLL_INTERVAL)
    return () => { if (timerRef.current) clearInterval(timerRef.current) }
  }, [fetchCompose])

  // 輸出更新時自動捲到最底
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [lastOutput, selectedId])

  const handleAction = async (serviceId: string, action: ComposeAction) => {
    setPending(p => ({ ...p, [serviceId]: true }))
    setLastOutput(o => ({ ...o, [serviceId]: { action, out: '', ok: true, streaming: true } }))
    try {
      for await (const { event, data } of api.composeStream(serviceId, action, env)) {
        if (event === 'start') {
          const { cmd } = data as { cmd?: string }
          setLastOutput(o => ({
            ...o,
            [serviceId]: { ...o[serviceId]!, out: `$ ${cmd ?? ''}
`, action, ok: true, streaming: true },
          }))
        } else if (event === 'log') {
          const raw = (data as { text: string }).text ?? ''
          // 去除 ANSI 控制序列（docker compose 即使設 NO_COLOR 仍可能輸出）
          const text = raw.replace(/\x1b\[[0-9;]*[mGKHFJABCDEMPXfnhlrstu]/g, '').replace(/\r/g, '')
          setLastOutput(o => ({
            ...o,
            [serviceId]: { ...o[serviceId]!, out: (o[serviceId]?.out ?? '') + text, action, ok: true, streaming: true },
          }))
        } else if (event === 'done') {
          const { success, exitCode } = data as { success: boolean; exitCode: number }
          const suffix = success ? '' : `\n\n[exit code ${exitCode ?? '?'}]`
          setLastOutput(o => ({
            ...o,
            [serviceId]: { ...o[serviceId]!, ok: success, streaming: false,
              out: (o[serviceId]?.out ?? '') + suffix },
          }))
        } else if (event === 'error') {
          throw new Error((data as { message: string }).message)
        }
      }
    } catch (e: any) {
      setLastOutput(o => ({ ...o, [serviceId]: { action, out: e.message, ok: false, streaming: false } }))
    } finally {
      setPending(p => ({ ...p, [serviceId]: false }))
      await fetchCompose()
    }
  }

  const selectedSvcId = selectedId ?? ''
  const selectedAgent = agents.find(a => `agent-${a.id}` === selectedSvcId)
  const selectedSvc   = composeMap[selectedSvcId]
  const isBusy        = !!pending[selectedSvcId]
  const output        = lastOutput[selectedSvcId]

  if (loading) return (
    <div className="flex items-center justify-center py-16 text-th-text-3 text-sm animate-pulse">
      載入中…
    </div>
  )

  return (
    <div className="p-3 sm:p-4 md:p-6 max-w-6xl mx-auto animate-fade-in">
      <div className="mb-4 flex items-center justify-between gap-3 flex-wrap">
        {/* Mobile back button when in detail view */}
        <div className="flex items-center gap-2">
          {mobileView === 'detail' && (
            <button
              onClick={() => setMobileView('list')}
              className="md:hidden flex items-center gap-1 text-sm text-th-primary font-medium"
            >
              <ChevronDown size={14} className="rotate-90" />返回
            </button>
          )}
          <h1 className={clsx(
            'text-xl font-bold text-th-text flex items-center gap-2',
            mobileView === 'detail' && 'md:block hidden',
          )}>
            <Bot size={20} className="text-th-primary" strokeWidth={1.8} />
            代理人控制台
          </h1>
          {mobileView === 'detail' && selectedAgent && (
            <h1 className="md:hidden text-base font-bold text-th-text">{selectedAgent.name}</h1>
          )}
        </div>
        <div className="flex items-center gap-2">
          <div className="relative">
            <select
              value={env}
              onChange={e => { setEnv(e.target.value as ComposeEnv); setLastOutput({}) }}
              className="appearance-none pl-3 pr-7 py-1.5 text-sm font-medium rounded-lg bg-th-surface border border-th-border text-th-text hover:border-th-border-2 focus:outline-none cursor-pointer"
            >
              <option value="dev">dev</option>
              <option value="qas">qas</option>
              <option value="prod">prod</option>
            </select>
            <ChevronDown size={12} className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-th-text-3" />
          </div>
          <button
            onClick={fetchCompose}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg bg-th-surface border border-th-border text-th-text-2 hover:bg-th-subtle hover:text-th-text transition-colors"
          >
            <RefreshCw size={13} />
            重整
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-4 rounded-xl bg-red-500/10 border border-red-200 dark:border-red-800 px-4 py-3 text-sm text-red-600 dark:text-red-400">
          {error}
        </div>
      )}
      {composeError && (
        <div className="mb-4 rounded-xl bg-amber-500/10 border border-amber-200 dark:border-amber-800 px-4 py-3 text-sm text-amber-700 dark:text-amber-400">
          容器管理暫時無法使用：{composeError}
        </div>
      )}

      <div className="flex gap-4 items-start">
        {/* Agent list — hidden on mobile when detail is shown */}
        <div className={clsx(
          'flex flex-col gap-1.5',
          'w-full md:w-56 md:flex-shrink-0',
          mobileView === 'detail' ? 'hidden md:flex' : 'flex',
        )}>
          {agents.map(agent => {
            const svcId  = `agent-${agent.id}`
            const svc    = composeMap[svcId]
            const cfg    = svc ? STATUS_CFG[svc.status] : null
            const active = selectedSvcId === svcId
            return (
              <button
                key={agent.id}
                onClick={() => { setSelectedId(svcId); setMobileView('detail') }}
                className={clsx(
                  'w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-left border transition-all duration-150',
                  active
                    ? 'bg-th-primary-soft border-th-primary/30 shadow-sm'
                    : 'bg-th-surface border-th-border hover:bg-th-subtle hover:border-th-border-2',
                )}
              >
                <Circle size={8} className={clsx('flex-shrink-0', cfg?.dot ?? 'fill-th-text-3')} />
                <div className="flex-1 min-w-0">
                  <p className={clsx('text-sm font-semibold truncate', active ? 'text-th-primary' : 'text-th-text')}>
                    {agent.name}
                  </p>
                  <p className="text-[11px] text-th-text-3 font-mono truncate">{agent.id}</p>
                </div>
                {active && <ChevronRight size={14} className="flex-shrink-0 text-th-primary" />}
              </button>
            )
          })}
        </div>

        {/* Detail panel — hidden on mobile when list is shown */}
        {selectedAgent ? (
          <div className={clsx(
            'flex-1 min-w-0 flex flex-col gap-4',
            mobileView === 'list' ? 'hidden md:flex' : 'flex',
          )}>
            <div className="bg-th-surface border border-th-border rounded-xl p-5">
              <div className="flex items-start justify-between gap-3 mb-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-th-primary-soft flex items-center justify-center flex-shrink-0">
                    <Bot size={20} className="text-th-primary" strokeWidth={1.8} />
                  </div>
                  <div>
                    <h2 className="text-base font-bold text-th-text">{selectedAgent.name}</h2>
                    <p className="text-xs text-th-text-3 font-mono">{selectedAgent.id}</p>
                  </div>
                </div>
                {selectedSvc && (
                  <span className={clsx(
                    'flex items-center gap-1.5 text-xs font-medium px-2.5 py-1 rounded-full border border-current/20',
                    STATUS_CFG[selectedSvc.status].badgeCls,
                  )}>
                    <Circle size={7} className={STATUS_CFG[selectedSvc.status].dot} />
                    {STATUS_CFG[selectedSvc.status].label}
                  </span>
                )}
              </div>
              {selectedAgent.description && (
                <p className="text-sm text-th-text-2 mb-2">{selectedAgent.description}</p>
              )}
              <div className="flex flex-wrap gap-3 text-xs text-th-text-3 font-mono">
                {selectedAgent.endpoint && <span>{selectedAgent.endpoint}</span>}
                {selectedSvc && <span>port {selectedSvc.port}</span>}
                {selectedSvc && <span>{selectedSvc.containerName}</span>}
              </div>
            </div>

            <div className="bg-th-surface border border-th-border rounded-xl p-5">
              <p className="text-xs font-semibold text-th-text-3 uppercase tracking-wider mb-3">
                Docker Compose — <span className="text-th-primary">{env}</span>
              </p>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {ACTIONS.map(act => {
                  const enabled = !isBusy && act.enableWhen(selectedSvc)
                  return (
                    <button
                      key={act.id}
                      disabled={!enabled}
                      onClick={() => handleAction(selectedSvcId, act.id)}
                      className={clsx(
                        'flex flex-col items-start gap-1.5 p-3 rounded-xl border transition-colors text-left',
                        'disabled:opacity-40 disabled:cursor-not-allowed',
                        enabled ? act.cls : 'border-th-border text-th-text-3',
                      )}
                    >
                      <span className="flex items-center gap-1.5 font-semibold text-sm">
                        {isBusy && output?.action === act.id
                          ? <RotateCcw size={14} className="animate-spin" />
                          : act.icon
                        }
                        {act.label}
                      </span>
                      <span className="text-[11px] font-mono opacity-60 truncate w-full">
                        {act.desc}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>

            {output && (
              <div className="bg-th-surface border border-th-border rounded-xl p-4">
                <div className="flex items-center gap-2 mb-2">
                  <Terminal size={13} className="text-th-text-3" />
                  <span className="text-xs font-semibold text-th-text-3">{output.action} 輸出</span>
                  {output.streaming && (
                    <span className="ml-auto flex items-center gap-1 text-xs text-th-primary animate-pulse">
                      <RotateCcw size={11} className="animate-spin" />串流中…
                    </span>
                  )}
                  {!output.streaming && !output.ok && <span className="ml-auto text-xs text-red-500 font-medium">失敗</span>}
                  {!output.streaming && output.ok && output.out && <span className="ml-auto text-xs text-green-500 font-medium">完成</span>}
                </div>
                <pre
                  ref={logRef}
                  className={clsx(
                  'text-[11px] font-mono whitespace-pre-wrap break-all max-h-64 overflow-y-auto',
                  output.ok ? 'text-th-text-2' : 'text-red-500 dark:text-red-400',
                )}>
                  {output.out || (output.streaming ? '' : '（無輸出）')}
                </pre>
              </div>
            )}
          </div>
        ) : (
          <div className="flex-1 flex items-center justify-center py-16 text-th-text-3 text-sm">
            選擇左側的代理人以開始操作
          </div>
        )}
      </div>

      <p className="mt-4 text-center text-xs text-th-text-3">
        每 {POLL_INTERVAL / 1000}s 自動更新容器狀態
      </p>
    </div>
  )
}
