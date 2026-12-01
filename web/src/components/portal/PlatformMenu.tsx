import { useCallback, useState, type MouseEvent } from 'react';
import { ArrowUpRight, ChevronDown, Search, LayoutGrid } from 'lucide-react';
import { useNavigation } from '../../context/NavigationContext';
import { useAuth } from '../../context/AuthContext';
import { BrandMark } from './Brand';
import { Dialog } from './Dialog';

export function PlatformMenu({ compact = false }: { compact?: boolean }) {
  const [open, setOpen] = useState(false), [query, setQuery] = useState('');
  const { groups, navigate } = useNavigation(), { member } = useAuth();
  const close = useCallback(() => { setOpen(false); setQuery(''); }, []);
  const go = (event: MouseEvent<HTMLAnchorElement>, path: string) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault(); close(); navigate(path);
  };
  const filtered = groups.map(group => ({ ...group, items: group.children.flatMap(child => 'to' in child ? [child] : child.children).filter(item => `${item.label} ${group.group}`.toLowerCase().includes(query.toLowerCase().trim())) })).filter(group => group.items.length);
  return <><button type="button" className={`ab-workspace-launcher${compact ? ' is-compact' : ''}`} aria-label="Agent Bot 功能選單" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}><BrandMark size={compact ? 24 : 28} /><span>Agent Bot</span><ChevronDown size={14} /></button>
    {open && <Dialog title="Agent Bot" onClose={close} className="ab-apps-dialog"><div className="ab-apps-intro"><LayoutGrid size={18} /><div><strong>你的工作入口</strong><p>對話、代理人與已開通的應用程式。</p></div></div>
      <label className="ab-search"><Search size={16} /><input autoFocus value={query} onChange={event => setQuery(event.target.value)} placeholder="搜尋功能" aria-label="搜尋平台功能" /></label>
      <nav className="ab-apps-list" aria-label="平台功能">{filtered.map(group => <section key={group.group}><h3>{group.group === 'BOT' ? '工作空間' : group.group}</h3><div className="ab-apps-grid">{group.items.map(({ to, label, icon: Icon }) => <a key={to} href={to} onClick={event => go(event, to)} aria-current={location.pathname === to.split('?')[0] && location.search === (to.includes('?') ? '?' + to.split('?')[1] : '') ? 'page' : undefined}><span className="ab-app-icon"><Icon size={19} /></span><span>{label}</span><ArrowUpRight size={14} /></a>)}</div></section>)}{!filtered.length && <p className="ab-empty">{query ? '找不到符合的功能。' : '目前沒有已開通的功能，請聯絡管理員。'}</p>}</nav>
      <footer className="ab-apps-footer"><span className="ab-avatar">{(member?.display_name || member?.username || 'A').slice(0, 1).toUpperCase()}</span><span>{member?.display_name || member?.username}<small>{member?.is_admin ? '管理員' : '成員'}</small></span></footer>
    </Dialog>}
  </>;
}
