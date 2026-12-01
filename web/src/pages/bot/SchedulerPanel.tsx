import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { AlertCircle, ArrowLeft, CalendarClock, ChevronDown, ChevronRight, Clock, Eye, Loader2, Pause, Play, Plus, RefreshCw, Trash2, Zap } from 'lucide-react';
import { api, type PiTask, type PiTaskRun, type PiTaskCreateDto, type PiScheduleType } from '../../lib/api';
import type { MemberUser } from '../../context/AuthContext';
import { WorkspaceDialog } from '../../components/bot/WorkspaceDialog';

const STATUS: Record<string, string> = { active: '排程中', pending: '等待', paused: '暫停', done: '完成', cancelled: '取消' };
const RUN_STATUS: Record<string, string> = { queued: '排隊', running: '執行中', done: '完成', failed: '失敗', timeout: '逾時', aborted: '中止' };
const PRESETS = [{ label: '每天 09:00', cron: '0 9 * * *' }, { label: '每天 18:00', cron: '0 18 * * *' }, { label: '每小時', cron: '0 * * * *' }, { label: '每週一 09:00', cron: '0 9 * * 1' }];
const failureMessage = (error: unknown) => error instanceof Error ? error.message : '操作失敗，請重試。';
const date = (value?: string) => value ? new Date(value).toLocaleString('zh-TW', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
function duration(start?: string, end?: string) {
  if (!start || !end) return '';
  const ms = new Date(end).getTime() - new Date(start).getTime();
  return Number.isFinite(ms) && ms >= 0 ? ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s' : '';
}
function Back({ onClick }: { onClick(): void }) {
  return <button type="button" className="ab-button" onClick={onClick}><ArrowLeft size={13} />返回清單</button>;
}
function Runs({ task, onBack }: { task: PiTask; onBack(): void }) {
  const [runs, setRuns] = useState<PiTaskRun[]>([]), [loading, setLoading] = useState(true), [error, setError] = useState(''), [expanded, setExpanded] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void api.piScheduleTaskRuns(task.id).then(value => { if (current) setRuns(value); })
      .catch(failure => { if (current) setError(failureMessage(failure)); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [task.id]);
  return <>
    <div className="ab-pane-toolbar"><Back onClick={onBack} /><p>最近 20 次執行</p></div>
    <div className="ab-pane-scroll">
      <p className="ab-pane-source">{task.prompt}</p>
      {loading && <div className="ab-pane-progress" role="status"><Loader2 size={20} className="animate-spin" />讀取執行記錄…</div>}
      {error && <div className="ab-pane-message is-error" role="alert"><AlertCircle size={15} />{error}</div>}
      {!loading && !error && !runs.length && <div className="ab-schedule-empty"><Clock size={25} /><p>尚無執行記錄</p></div>}
      {runs.map(run => <section key={run.id} className="ab-schedule-run">
        <button type="button" onClick={() => setExpanded(value => value === run.id ? null : run.id)} aria-expanded={expanded === run.id}>
          <span className="ab-pane-badge">{RUN_STATUS[run.status] || run.status}</span><time>{date(run.triggeredAt)}</time><span>{duration(run.startedAt, run.finishedAt)}</span>{expanded === run.id ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        {expanded === run.id && <div>{run.result && <pre>{run.result}</pre>}{run.error && <pre role="alert">{run.error}</pre>}{run.sessionId && <small>Session：{run.sessionId}</small>}</div>}
      </section>)}
    </div>
  </>;
}
function CreateForm({ defaultAgentId, onBack, onCreate }: { defaultAgentId: string; onBack(): void; onCreate(dto: PiTaskCreateDto): Promise<void> }) {
  const [agentId, setAgentId] = useState(defaultAgentId), [prompt, setPrompt] = useState(''), [type, setType] = useState<PiScheduleType>('cron');
  const [cron, setCron] = useState('0 9 * * *'), [runAt, setRunAt] = useState(''), [retries, setRetries] = useState(0);
  const [submitting, setSubmitting] = useState(false), [error, setError] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    if (!agentId.trim() || !prompt.trim()) { setError('請填入代理人 ID 與任務指令。'); return; }
    if (type === 'cron' && !cron.trim()) { setError('請填入 Cron 表達式。'); return; }
    if (type === 'once' && !runAt) { setError('請選擇執行時間。'); return; }
    setSubmitting(true); setError('');
    try {
      await onCreate({ agentId: agentId.trim(), prompt: prompt.trim(), scheduleType: type, scheduleCron: type === 'cron' ? cron.trim() : undefined, runAt: type === 'once' ? new Date(runAt).toISOString() : undefined, maxRetry: retries });
      onBack();
    } catch (failure) { setError(failureMessage(failure)); }
    finally { setSubmitting(false); }
  };
  return <form className="ab-schedule-form" onSubmit={event => void submit(event)}>
    <div className="ab-pane-toolbar"><Back onClick={onBack} /><p>設定代理人、任務與執行時間</p></div>
    <div className="ab-pane-scroll">
      <div className="ab-schedule-field"><label htmlFor="ab-schedule-agent">代理人 ID</label><input id="ab-schedule-agent" value={agentId} onChange={event => setAgentId(event.target.value)} required /><small>預設使用目前聊天室的代理人。</small></div>
      <div className="ab-schedule-field"><label htmlFor="ab-schedule-prompt">任務指令</label><textarea id="ab-schedule-prompt" value={prompt} onChange={event => setPrompt(event.target.value)} rows={4} placeholder="請整理今天的資料並產出摘要…" required /></div>
      <div className="ab-schedule-grid">
        <div className="ab-schedule-field"><label htmlFor="ab-schedule-type">排程類型</label><select id="ab-schedule-type" value={type} onChange={event => setType(event.target.value as PiScheduleType)}><option value="cron">定期執行（Cron）</option><option value="once">單次執行</option><option value="manual">手動觸發</option></select></div>
        <div className="ab-schedule-field"><label htmlFor="ab-schedule-retries">最大重試次數</label><input id="ab-schedule-retries" type="number" min={0} max={10} value={retries} onChange={event => setRetries(Number(event.target.value))} /></div>
      </div>
      {type === 'cron' && <div className="ab-schedule-field"><label htmlFor="ab-schedule-cron">Cron 表達式</label><div className="ab-schedule-presets">{PRESETS.map(preset => <button key={preset.cron} type="button" className="ab-button" aria-pressed={cron === preset.cron} onClick={() => setCron(preset.cron)}>{preset.label}</button>)}</div><input id="ab-schedule-cron" value={cron} onChange={event => setCron(event.target.value)} required /><small>執行時區依平台排程服務設定。</small></div>}
      {type === 'once' && <div className="ab-schedule-field"><label htmlFor="ab-schedule-once">執行時間</label><input id="ab-schedule-once" type="datetime-local" value={runAt} onChange={event => setRunAt(event.target.value)} required /></div>}
      {error && <div className="ab-pane-message is-error" role="alert"><AlertCircle size={15} />{error}</div>}
    </div>
    <footer className="ab-pane-footer"><button type="button" className="ab-button" onClick={onBack}>取消</button><button type="submit" className="ab-button is-primary" disabled={submitting}>{submitting ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}建立排程</button></footer>
  </form>;
}
function TaskItem({ task, busy, onStatus, onDelete, onTrigger, onRuns }: {
  task: PiTask; busy: boolean; onStatus(status: 'active' | 'paused'): void; onDelete(): void; onTrigger(): void; onRuns(): void;
}) {
  const [confirming, setConfirming] = useState(false);
  return <article className="ab-schedule-row">
    <div className="ab-schedule-row-header">
      <div><div className="ab-insight-meta"><span className="ab-pane-badge">{STATUS[task.status] || task.status}</span><span>{task.agentId}</span><span><Clock size={11} style={{ display: 'inline', marginRight: 4 }} />{task.scheduleType === 'cron' ? task.scheduleCron : task.scheduleType === 'once' ? date(task.runAt) : '手動觸發'}</span></div>
        <p className="ab-schedule-prompt">{task.prompt}</p><p className="ab-schedule-owner">{task.ownerUserKey} · {date(task.createdAt)}</p>
      </div>
      <div className="ab-schedule-actions">
        <button type="button" className="ab-icon-button" title="執行記錄" aria-label="執行記錄" onClick={onRuns}><Eye size={15} /></button>
        <button type="button" className="ab-icon-button" title="立即執行" aria-label="立即執行" disabled={busy || task.status === 'cancelled'} onClick={onTrigger}><Zap size={15} /></button>
        {(task.status === 'active' || task.status === 'pending') && <button type="button" className="ab-icon-button" title="暫停" aria-label="暫停" disabled={busy} onClick={() => onStatus('paused')}><Pause size={15} /></button>}
        {task.status === 'paused' && <button type="button" className="ab-icon-button" title="恢復" aria-label="恢復" disabled={busy} onClick={() => onStatus('active')}><Play size={15} /></button>}
        <button type="button" className="ab-icon-button" title="刪除排程" aria-label="刪除排程" disabled={busy} onClick={() => setConfirming(value => !value)}><Trash2 size={15} /></button>
      </div>
    </div>
    {confirming && <div className="ab-schedule-confirm"><span>確定刪除這項排程？</span><button type="button" className="ab-button" disabled={busy} onClick={() => setConfirming(false)}>取消</button><button type="button" className="ab-button" disabled={busy} onClick={onDelete}>確認刪除</button></div>}
  </article>;
}
export default function SchedulerPanel({ member, selectedAgentId, onClose }: { member: MemberUser | null; selectedAgentId: string; onClose(): void }) {
  const [tasks, setTasks] = useState<PiTask[]>([]), [folders, setFolders] = useState<string[]>([]), [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState(''), [view, setView] = useState<'list' | 'create'>('list'), [task, setTask] = useState<PiTask | null>(null);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null), [busyId, setBusyId] = useState('');
  const pending = useRef(false), loadVersion = useRef(0);
  useEffect(() => () => { loadVersion.current++; }, []);
  useEffect(() => {
    let current = true;
    void api.piSchedulableFolders().then(value => { if (current) setFolders(value); })
      .catch(() => { if (current) setFolders((member?.permissions || []).filter(permission => permission.canSchedule).map(permission => permission.groupFolder)); });
    return () => { current = false; };
  }, [member]);
  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    setLoading(true);
    try { const value = await api.piScheduleTasks(); if (version === loadVersion.current) setTasks(value); return true; }
    catch (error) { if (version === loadVersion.current) setMessage({ text: failureMessage(error), error: true }); return false; }
    finally { if (version === loadVersion.current) setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const action = async (id: string, work: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true; setBusyId(id); setMessage(null);
    try { await work(); } catch (error) { setMessage({ text: failureMessage(error), error: true }); }
    finally { pending.current = false; setBusyId(''); }
  };
  const canCreate = !!member?.is_admin || folders.length > 0;
  const displayed = tasks.filter(item => !filter || item.status === filter);
  const back = () => { setTask(null); setView('list'); };
  return <WorkspaceDialog title={task ? '執行記錄' : view === 'create' ? '新增排程' : '任務排程'} onClose={onClose} className="ab-scheduler-dialog">
    {task ? <Runs key={task.id} task={task} onBack={back} /> : view === 'create' ? <CreateForm defaultAgentId={selectedAgentId} onBack={back} onCreate={async dto => {
      await api.piScheduleTaskCreate(dto);
      const refreshed = await load();
      setMessage(refreshed ? { text: '任務已建立。' } : { text: '任務已建立，但無法更新清單。請重新整理。', error: true });
    }} /> : <>
      <div className="ab-pane-toolbar"><p>{tasks.length} 項任務{!member?.is_admin && folders.length > 0 ? ' · 可排程：' + folders.join('、') : ''}</p>
        <button type="button" className="ab-button" disabled={loading} onClick={() => { setMessage(null); void load(); }} aria-label="重新整理排程"><RefreshCw size={13} className={loading ? 'animate-spin' : ''} />重新整理</button>
        {canCreate && <button type="button" className="ab-button is-primary" onClick={() => { setMessage(null); setView('create'); }}><Plus size={13} />新增排程</button>}
      </div>
      <div className="ab-schedule-tabs" role="group" aria-label="排程狀態篩選">{['', 'active', 'pending', 'paused', 'done', 'cancelled'].map(status => <button type="button" key={status} aria-pressed={filter === status} onClick={() => setFilter(status)}>{status ? STATUS[status] : '全部'}</button>)}</div>
      {message && <div className={'ab-pane-message ab-scheduler-message' + (message.error ? ' is-error' : '')} role={message.error ? 'alert' : 'status'}>{message.error && <AlertCircle size={15} />}{message.text}</div>}
      <div className="ab-pane-scroll ab-schedule-list">
        {loading ? <div className="ab-pane-progress" role="status"><Loader2 size={20} className="animate-spin" />讀取排程…</div> : !displayed.length ? <div className="ab-schedule-empty"><CalendarClock size={28} /><p>尚無{filter ? STATUS[filter] : ''}任務</p><small>{canCreate ? '新增排程，讓代理人依指定時間處理工作。' : '建立排程需要平台授權。'}</small></div> : displayed.map(item => <TaskItem key={item.id} task={item} busy={!!busyId} onRuns={() => setTask(item)}
          onStatus={status => void action(item.id, async () => { await api.piScheduleTaskUpdateStatus(item.id, status); setTasks(values => values.map(value => value.id === item.id ? { ...value, status } : value)); })}
          onDelete={() => void action(item.id, async () => { await api.piScheduleTaskDelete(item.id); setTasks(values => values.filter(value => value.id !== item.id)); setMessage({ text: '排程已刪除。' }); })}
          onTrigger={() => void action(item.id, async () => { await api.piScheduleTaskTrigger(item.id); setMessage({ text: '已觸發執行，可在執行記錄查看結果。' }); })} />)}
      </div>
    </>}
  </WorkspaceDialog>;
}
