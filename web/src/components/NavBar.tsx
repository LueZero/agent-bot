import { useCallback, useEffect, useState, type MouseEvent } from 'react';
import { ChevronRight, Search, Settings2 } from 'lucide-react';
import { useLocation } from 'react-router-dom';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import { useNavigation } from '../context/NavigationContext';
import { getActiveNavItem } from '../lib/nav-active';
import { Brand } from './portal/Brand';
import { PlatformMenu } from './portal/PlatformMenu';
import { SettingsPanel } from './bot/pi-chat/settings';
import type { NavItem } from '../nav';

export function NavBar() {
  const { groups, navigate } = useNavigation(), { member } = useAuth(), { apiConnected } = useApp(), location = useLocation();
  const [query, setQuery] = useState(''), [settings, setSettings] = useState<string | null>(null);
  const closeSettings = useCallback(() => setSettings(null), []);
  const items = groups.flatMap(group => group.children.flatMap(child => 'to' in child ? [child] : child.children));
  const active = getActiveNavItem(items, location);
  useEffect(() => { document.title = active ? active.label + ' · Agent Bot' : 'Agent Bot'; }, [active?.label]);
  const go = (event: MouseEvent<HTMLAnchorElement>, path: string) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault(); navigate(path);
  };
  const link = ({ to, label, icon: Icon }: NavItem) => <a key={to} href={to} onClick={event => go(event, to)} aria-current={active?.to === to ? 'page' : undefined}><Icon size={16} strokeWidth={1.7} /><span>{label}</span></a>;
  const matches = (item: NavItem, group: string) => (item.label + ' ' + group).toLowerCase().includes(query.trim().toLowerCase());
  return <><aside className="agent-bot-ui ab-platform-sidebar" aria-label="平台導覽"><header><a href="/" onClick={event => go(event, '/')} aria-label="Agent Bot 首頁"><Brand /></a><span className={'ab-connection' + (apiConnected ? ' is-online' : '')} role="status" aria-label={apiConnected ? '服務已連線' : '服務未連線'} /></header>
    <label className="ab-search"><Search size={14} /><input aria-label="搜尋導覽" placeholder="搜尋功能" value={query} onChange={event => setQuery(event.target.value)} /></label>
    <nav className="ab-platform-nav">{groups.map(group => {
      const visible = group.children.filter(child => 'to' in child ? matches(child, group.group) : child.children.some(item => matches(item, group.group)));
      if (!visible.length) return null;
      const hasActive = group.children.some(child => 'to' in child ? child.to === active?.to : child.children.some(item => item.to === active?.to));
      return <details key={group.group} open={!!query.trim() || hasActive}><summary><ChevronRight size={11} />{group.group === 'BOT' ? '工作空間' : group.group}</summary>{visible.map(child => 'to' in child ? link(child) : <div key={child.group} className="ab-nav-subgroup"><p>{child.group}</p>{child.children.filter(item => matches(item, group.group)).map(link)}</div>)}</details>;
    })}</nav><footer className="ab-platform-footer"><button type="button" onClick={() => setSettings('account')} aria-label="帳號設定"><span className="ab-avatar">{(member?.display_name || member?.username || 'A').slice(0, 1).toUpperCase()}</span><span><strong>{member?.display_name || member?.username}</strong><small>{member?.is_admin ? '管理員' : '成員'}</small></span></button><button type="button" className="ab-icon-button" aria-label="設定" onClick={() => setSettings('general')}><Settings2 size={17} /></button></footer>
  </aside><header className="agent-bot-ui ab-mobile-header"><PlatformMenu compact /><button type="button" className="ab-icon-button" aria-label="設定" onClick={() => setSettings('general')}><Settings2 size={18} /></button></header>{settings && <SettingsPanel initialSection={settings} onClose={closeSettings} />}</>;
}
