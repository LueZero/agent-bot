import { useCallback, useState } from 'react';
import { ChevronUp } from 'lucide-react';
import { useAuth } from '../../../context/AuthContext';
import { useApp } from '../../../context/AppContext';
import { PlatformMenu } from '../../portal/PlatformMenu';
import { SettingsPanel } from './settings';
export function WorkspaceBrand() {
  const { apiConnected } = useApp();
  return <div className="agent-bot-ui ab-workspace-brand"><PlatformMenu /><span className={`ab-connection${apiConnected ? ' is-online' : ''}`} role="status" aria-label={apiConnected ? '服務已連線' : '服務未連線'} title={apiConnected ? '服務已連線' : '服務未連線'} /></div>;
}
export function WorkspaceAccount({ onOpenSettings }: { onOpenSettings?(): void }) {
  const { member } = useAuth(), [open, setOpen] = useState(false), close = useCallback(() => setOpen(false), []);
  return <><button type="button" className="agent-bot-ui ab-workspace-account" aria-label="帳號設定" onClick={() => onOpenSettings ? onOpenSettings() : setOpen(true)}><span className="ab-avatar">{(member?.display_name || member?.username || 'A').slice(0, 1).toUpperCase()}</span><span><strong>{member?.display_name || member?.username}</strong><small>{member?.is_admin ? '管理員' : '個人工作空間'}</small></span><ChevronUp size={15} /></button>{open && <SettingsPanel initialSection="account" onClose={close} />}</>;
}
