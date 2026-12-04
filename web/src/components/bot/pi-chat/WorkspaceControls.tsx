import { createContext, useContext, type ReactNode } from 'react';
import { CalendarClock, Loader2, Sparkles } from 'lucide-react';
import type { AgentInfo } from '../../../lib/api';
import VoiceControl from '../VoiceControl';

interface Controls {
  agents: AgentInfo[]; agentId: string; onAgentChange(id: string): void;
  canAnalyze: boolean; analyzing: boolean; onAnalyze(): void;
  canSchedule: boolean; onSchedule(): void;
  voice?: { userId: string; sessionId: string; agentId: string };
}
const Context = createContext<Controls | null>(null);
export function WorkspaceControlsProvider({ value, children }: { value: Controls; children: ReactNode }) {
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
/** Rendered by the native chat toolbar, after its tool controls. */
export function WorkspaceControls({ mobile = false }: { mobile?: boolean }) {
  const controls = useContext(Context);
  if (!controls) return null;
  return <div className={`ab-chat-controls${mobile ? ' is-mobile' : ''}`} role="group" aria-label="平台代理人功能">
    <label><span className="sr-only">代理人</span><select aria-label="選擇代理人" title="選擇工作區代理人" value={controls.agentId} onChange={event => controls.onAgentChange(event.target.value)}>{controls.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select></label>
    <button type="button" className="ab-chat-action" title={controls.analyzing ? '查看分析進度' : '分析目前對話'} aria-label="分析目前對話" disabled={!controls.canAnalyze && !controls.analyzing} onClick={controls.onAnalyze}>{controls.analyzing ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}{!mobile && <span>分析</span>}</button>
    {controls.canSchedule && <button type="button" className="ab-chat-action" title="任務排程" aria-label="任務排程" onClick={controls.onSchedule}><CalendarClock size={14} />{!mobile && <span>排程</span>}</button>}
  </div>;
}

export function WorkspaceVoiceButton({ size }: { size: number }) {
  const controls = useContext(Context);
  if (!controls) return null;
  const voice = controls.voice;
  return <VoiceControl key={voice ? `${voice.userId}:${voice.agentId}:${voice.sessionId}` : 'disabled'} size={size} sessionId={voice?.sessionId} agentId={voice?.agentId} />;
}
