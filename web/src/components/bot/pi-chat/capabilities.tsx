import { type ReactNode } from 'react';
import { useApp } from '../../../context/AppContext';
import { sessionMenuEntries } from '../../../vendor/pi-web/chat/lib/sidebar-actions';
export { SettingsPanel, SettingsSectionIcon } from './settings';
export function useTheme() { const app = useApp(), theme = app.theme ?? 'light'; return { theme, preference: theme, isDark: theme === 'dark', setThemePreference: (value: string) => { if (value !== theme)
        app.toggleTheme?.(); } }; }
export const isDarkTheme = (value: string) => value === 'dark';
export const DisabledControl = () => null;
export const TerminalPanel = () => null;
export const DebugPanel = () => null;
export const DebugPanelBoundary = ({ children }: {
    children: ReactNode;
}) => <>{children}</>;
export function platformSessionMenuEntries(context: any, status: any, readOnly = false) { return sessionMenuEntries(context, status).filter((entry: any) => entry.id !== 'fork' && (!readOnly || !['rename', 'delete'].includes(entry.id))); }
