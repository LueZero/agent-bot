import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Bot, Cpu, Layers3, Plug, Puzzle, Settings2, UserRound, LogOut, ArrowUpRight, Loader2 } from 'lucide-react';
import { useAuth } from '../../../context/AuthContext';
import { useApp } from '../../../context/AppContext';
import { useNavigation } from '../../../context/NavigationContext';
import { Dialog } from '../../portal/Dialog';
import { BrandMark } from '../../portal/Brand';
import { api, type AgentInfo } from '../../../lib/api';
import { coreJson, workspaceContext, type Row } from './context';
import { platformFetch } from './transport';
import { useChatAppearance } from '../../../vendor/pi-web/chat/hooks/useChatAppearance';
import { useEnterSendMode, setEnterSendMode } from '../../../vendor/pi-web/chat/hooks/useEnterSendMode';
import { useFilesPlacement, setFilesPlacement } from '../../../vendor/pi-web/chat/hooks/useFilesPlacement';
import { isThinkingExpandedByDefault, setThinkingExpandedByDefault } from '../../../vendor/pi-web/chat/lib/thinking-expansion-preference';

const sections = [
  { id: 'general', label: '一般', icon: Settings2 }, { id: 'models', label: '模型', icon: Cpu },
  { id: 'skills', label: '技能', icon: Layers3 }, { id: 'agents', label: '代理人', icon: Bot },
  { id: 'plugins', label: '套件', icon: Puzzle }, { id: 'mcp', label: 'MCP', icon: Plug },
  { id: 'account', label: '帳號', icon: UserRound },
];
export function SettingsSectionIcon({ section, size = 16, strokeWidth = 1.8 }: { section: string; size?: number; strokeWidth?: number }) {
  const Icon = sections.find(item => item.id === section)?.icon ?? Settings2;
  return <Icon size={size} strokeWidth={strokeWidth} aria-hidden="true" />;
}
function Setting({ id, title, description, children }: { id: string; title: string; description?: string; children: ReactNode }) {
  return <div className="ab-setting-row"><div><label htmlFor={id}>{title}</label>{description && <p>{description}</p>}</div><div className="ab-setting-control">{children}</div></div>;
}
function General({ quoteSelectionEnabled, onQuoteSelectionChange }: { quoteSelectionEnabled?: boolean; onQuoteSelectionChange?(value: boolean): void }) {
  const app = useApp(), appearance = useChatAppearance(), enter = useEnterSendMode(), files = useFilesPlacement();
  const [thinking, setThinking] = useState(isThinkingExpandedByDefault);
  return <><h3>外觀</h3><div className="ab-setting-group">
    <Setting id="ab-theme" title="主題" description="套用至整個 Agent Bot。"><select id="ab-theme" value={app.theme ?? 'light'} onChange={event => { if (event.target.value !== (app.theme ?? 'light')) app.toggleTheme?.(); }}><option value="light">明亮</option><option value="dark">深色</option></select></Setting>
    <Setting id="ab-font-size" title="文字大小"><input id="ab-font-size" aria-label="文字大小" type="range" min="12" max="24" value={appearance.fontSize} onChange={event => appearance.setFontSize(Number(event.target.value))} /><output htmlFor="ab-font-size">{appearance.fontSize} px</output></Setting>
    <Setting id="ab-chat-width" title="聊天內容寬度" description="視窗較窄時會自動配合可用空間。"><input id="ab-chat-width" aria-label="聊天內容寬度" type="range" min="820" max="2000" step="20" value={appearance.width} onChange={event => appearance.setWidth(Number(event.target.value))} /><output htmlFor="ab-chat-width">{appearance.width} px</output></Setting>
    <Setting id="ab-thinking" title="預設展開思考過程"><input id="ab-thinking" type="checkbox" role="switch" checked={thinking} onChange={event => { setThinking(event.target.checked); setThinkingExpandedByDefault(event.target.checked); }} /></Setting>
  </div><h3>輸入與工作區</h3><div className="ab-setting-group">
    <Setting id="ab-send-mode" title="傳送訊息" description="保留原版輸入框的鍵盤操作。"><select id="ab-send-mode" value={enter} onChange={event => setEnterSendMode(event.target.value)}><option value="enter">Enter 傳送</option><option value="ctrlEnter">Ctrl / ⌘ + Enter 傳送</option></select></Setting>
    <Setting id="ab-files-placement" title="檔案面板位置"><select id="ab-files-placement" value={files} onChange={event => setFilesPlacement(event.target.value)}><option value="below">對話清單下方</option><option value="tab">獨立分頁</option></select></Setting>
    {onQuoteSelectionChange && <Setting id="ab-quote" title="選取文字引用" description="選取對話文字後，可加入輸入框。"><input id="ab-quote" type="checkbox" role="switch" checked={quoteSelectionEnabled ?? true} onChange={event => onQuoteSelectionChange(event.target.checked)} /></Setting>}
  </div><div className="ab-setting-preview"><span>Aa</span><div><strong>讓工作區適合你的工作方式</strong><p>顯示與輸入偏好會在這個瀏覽器保存。</p></div><button type="button" className="ab-button" onClick={() => { appearance.setFontSize(14); appearance.setWidth(820); }}>重設顯示</button></div></>;
}
function AgentResources({ section, sessionId, onClose }: { section: string; sessionId?: string | null; onClose(): void }) {
  const [agents, setAgents] = useState<AgentInfo[]>([]), [agentId, setAgentId] = useState(''), [skills, setSkills] = useState<Row[]>([]), [prompts, setPrompts] = useState<Row[]>([]), [runtime, setRuntime] = useState<Row | null>(null), [error, setError] = useState(''), [loading, setLoading] = useState(true), [revision, setRevision] = useState(0);
  const { token } = useAuth(), navigation = useNavigation();
  useEffect(() => { let cancelled = false; setLoading(true); setError(''); void api.agents().then(list => { if (cancelled) return; setAgents(list); let current = ''; try { current = workspaceContext().agentId; } catch { /* outside chat */ } setAgentId(value => list.some(agent => agent.id === value) ? value : list.find(agent => agent.id === current)?.id ?? list[0]?.id ?? ''); }).catch(reason => { if (!cancelled) setError(String(reason)); }).finally(() => { if (!cancelled) setLoading(false); }); return () => { cancelled = true; }; }, [token, revision]);
  useEffect(() => {
    if (!agentId) return;
    const controller = new AbortController(); let cancelled = false; setError(''); setSkills([]); setPrompts([]); setRuntime(null);
    const load = async () => {
      try {
        if (section === 'skills') {
          setLoading(true);
          const [actualSkills, actualPrompts] = await Promise.all(['skills', 'prompts'].map(kind => coreJson(`/api/agents/${encodeURIComponent(agentId)}/${kind}`, { signal: controller.signal }, token ?? undefined)));
          if (!cancelled) { setSkills(actualSkills); setPrompts(actualPrompts); }
        } else if (sessionId && agentId === workspaceContext().agentId) {
          const response = await platformFetch(`/pi-native-api/agent/${encodeURIComponent(sessionId)}`, { method: 'POST', body: JSON.stringify({ type: 'get_state' }) });
          const result = await response.json(); if (!response.ok) throw Error(result.error ?? '無法讀取執行資訊');
          if (!cancelled) setRuntime(result.data?.platformRuntime ?? null);
        }
      } catch (reason) { if (!cancelled && !controller.signal.aborted) setError(String(reason)); }
      finally { if (!cancelled) setLoading(false); }
    }; void load(); return () => { cancelled = true; controller.abort(); };
  }, [agentId, section, sessionId, token, revision]);
  const agent = agents.find(item => item.id === agentId) as Row | undefined;
  const canManage = navigation.groups.some(group => group.children.some(child => 'to' in child && child.to === '/agents'));
  return <><div className="ab-resource-toolbar"><label htmlFor="ab-resource-agent">代理人</label><select id="ab-resource-agent" value={agentId} onChange={event => setAgentId(event.target.value)}>{agents.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select>{canManage && <button className="ab-button" onClick={() => { onClose(); navigation.navigate('/agents'); }}>管理代理人<ArrowUpRight size={13} /></button>}</div>
    {loading && <p className="ab-inline-state"><Loader2 size={16} className="animate-spin" />讀取中…</p>}
    {error && <div className="ab-inline-error" role="alert">{error}<button className="ab-button" onClick={() => setRevision(value => value + 1)}>重試</button></div>}
    {!loading && !error && agent && (section === 'skills' ? <><h3>已提供的技能</h3>{skills.length ? <div className="ab-resource-list">{skills.map(item => <article key={item.name}><Layers3 size={18} /><div><strong>{item.name}</strong><p>{item.description || '此技能由代理人載入。'}</p></div></article>)}</div> : <p className="ab-empty">此代理人尚未提供可列出的技能。</p>}<h3>提示詞命令</h3>{prompts.length ? <div className="ab-resource-list">{prompts.map(item => <article key={item.name}><span className="ab-command-icon">/</span><div><strong>/{item.name}</strong><p>{item.description}</p></div></article>)}</div> : <p className="ab-empty">此代理人尚未提供提示詞命令。</p>}</> : <><div className="ab-resource-card"><span className="ab-resource-symbol">{section === 'models' ? <Cpu size={25} /> : <Bot size={25} />}</span><div><h3>{section === 'models' ? runtime?.model?.name || runtime?.model?.id || agent.model || '由代理人選用模型' : agent.name}</h3><p>{section === 'models' ? runtime?.model?.provider || agent.provider || '依代理人設定' : agent.description || '由平台管理的代理人。'}</p></div><span className="ab-badge">{runtime?.model ? '執行資訊' : '代理人設定'}</span></div><dl className="ab-facts"><div><dt>代理人</dt><dd>{agent.name}</dd></div><div><dt>模型</dt><dd>{runtime?.model?.id || agent.model || '未提供'}</dd></div><div><dt>思考等級</dt><dd>{runtime?.thinkingLevel ?? agent.thinkingLevel ?? '依模型預設'}</dd></div>{(runtime?.model?.contextWindow || agent.contextWindow) && <div><dt>Context Window</dt><dd>{Number(runtime?.model?.contextWindow || agent.contextWindow).toLocaleString()} tokens</dd></div>}</dl>{runtime?.capabilities?.resolved && <><h3>目前啟用的工具</h3><div className="ab-tool-chips">{runtime.capabilities.tools.map((tool: Row) => <span key={tool.name} title={tool.description}>{tool.name}</span>)}</div></>}<p className="ab-help">模型、工具與執行權限由平台代理人配置管理。</p></>)}
    {!loading && !error && !agent && <p className="ab-empty">目前沒有可存取的代理人。</p>}
  </>;
}
function PasswordForm() {
  const { token } = useAuth();
  const [current, setCurrent] = useState(''), [next, setNext] = useState(''), [repeat, setRepeat] = useState(''), [saving, setSaving] = useState(false), [message, setMessage] = useState(''), [success, setSuccess] = useState(false);
  const save = async (event: FormEvent) => {
    event.preventDefault(); setSuccess(false);
    if (next.length < 8 || next !== repeat) { setMessage(next.length < 8 ? '新密碼需至少 8 個字元。' : '兩次輸入的新密碼不相同。'); return; }
    setSaving(true); setMessage('');
    try { const response = await fetch('/api/members/auth/me/password', { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ currentPassword: current, newPassword: next }) }); const result = await response.json().catch(() => ({})); if (!response.ok) throw Error(result.error ?? '密碼更新失敗'); setSuccess(true); setMessage('密碼已更新。'); setCurrent(''); setNext(''); setRepeat(''); }
    catch (reason) { setMessage(reason instanceof Error ? reason.message : '無法連線，請稍後再試。'); }
    finally { setSaving(false); }
  };
  return <form className="ab-password-form" onSubmit={event => void save(event)}><h3>修改密碼</h3><label htmlFor="ab-current-password">目前密碼</label><input id="ab-current-password" autoComplete="current-password" type="password" required disabled={saving} value={current} onChange={event => setCurrent(event.target.value)} /><label htmlFor="ab-new-password">新密碼</label><input id="ab-new-password" autoComplete="new-password" type="password" minLength={8} required disabled={saving} value={next} onChange={event => setNext(event.target.value)} /><label htmlFor="ab-repeat-password">確認新密碼</label><input id="ab-repeat-password" autoComplete="new-password" type="password" minLength={8} required disabled={saving} value={repeat} onChange={event => setRepeat(event.target.value)} />{message && <p role={success ? 'status' : 'alert'} className={success ? 'ab-success' : 'ab-error-text'}>{message}</p>}<button className="ab-button is-primary" disabled={saving}>{saving ? '儲存中…' : '更新密碼'}</button></form>;
}
function Account({ onClose }: { onClose(): void }) {
  const { member, logout } = useAuth(), { navigate } = useNavigation();
  const [error, setError] = useState('');
  return <><div className="ab-account-card"><span className="ab-avatar is-large">{(member?.display_name || member?.username || 'A').slice(0, 1).toUpperCase()}</span><div><h3>{member?.display_name || member?.username}</h3><p>{member?.email || member?.username}</p></div><span className="ab-badge">{member?.is_admin ? '管理員' : '成員'}</span></div><dl className="ab-facts"><div><dt>帳號</dt><dd>{member?.username}</dd></div>{member?.department && <div><dt>部門</dt><dd>{member.department}</dd></div>}</dl>{member?.auth_source === 'manual' ? <PasswordForm /> : <p className="ab-help">帳號與密碼由組織的登入服務管理。</p>}<div className="ab-account-signout"><p>登出這個裝置上的 Agent Bot。</p><button className="ab-button" onClick={() => { void logout().then(() => { onClose(); navigate('/login'); }).catch(reason => setError(String(reason))); }}><LogOut size={15} />登出</button></div>{error && <p role="alert" className="ab-error-text">{error}</p>}</>;
}
export function SettingsPanel({ initialSection = 'general', onClose, sessionId, quoteSelectionEnabled, onQuoteSelectionChange }: { initialSection?: string; openAtHome?: boolean; cwd?: string | null; sessionId?: string | null; onClose(): void; quoteSelectionEnabled?: boolean; onQuoteSelectionChange?(value: boolean): void }) {
  const [section, setSection] = useState(sections.some(item => item.id === initialSection) ? initialSection : 'general');
  useEffect(() => { setSection(sections.some(item => item.id === initialSection) ? initialSection : 'general'); }, [initialSection]);
  const close = useCallback(() => onClose(), [onClose]);
  return <Dialog title="設定" onClose={close} className="ab-settings-dialog"><div className="ab-settings-shell"><nav className="ab-settings-nav" aria-label="設定分類"><div className="ab-settings-brand"><BrandMark size={26} /><strong>Agent Bot</strong></div>{sections.map(({ id, label, icon: Icon }) => <button key={id} type="button" aria-current={section === id ? 'page' : undefined} onClick={() => setSection(id)}><Icon size={17} /><span>{label}</span>{['plugins', 'mcp'].includes(id) && <span className="ab-unavailable-dot" title="尚未開放" />}</button>)}</nav><section className="ab-settings-content" aria-label={sections.find(item => item.id === section)?.label}><header><h2>{sections.find(item => item.id === section)?.label}</h2><p>{section === 'general' ? '調整外觀與工作方式。' : section === 'account' ? '管理個人帳號與登入。' : '檢視這個工作區提供的能力。'}</p></header>
    {section === 'general' ? <General quoteSelectionEnabled={quoteSelectionEnabled} onQuoteSelectionChange={onQuoteSelectionChange} /> : ['models', 'skills', 'agents'].includes(section) ? <AgentResources key={section} section={section} sessionId={sessionId} onClose={onClose} /> : section === 'account' ? <Account onClose={onClose} /> : <div className="ab-unavailable"><SettingsSectionIcon section={section} size={32} /><h3>{section === 'mcp' ? 'MCP 設定' : '套件管理'}</h3><span className="ab-badge">尚未開放</span><p>{section === 'mcp' ? '此入口保留供後續配置 MCP。現有代理人的工具仍由執行端載入。' : '此入口保留供後續管理套件。目前可使用的平台功能請從 Agent Bot 功能選單開啟。'}</p></div>}
  </section></div></Dialog>;
}
