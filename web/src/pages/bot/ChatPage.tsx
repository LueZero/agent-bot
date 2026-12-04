import { useCallback, useEffect, useRef, useState } from 'react';
import { GitPullRequest, ArrowUpLeft } from 'lucide-react';
import { api, type AgentInfo, type InsightRecord } from '../../lib/api';
import { useAuth } from '../../context/AuthContext';
import { getStorage, setStorage, STORAGE_KEYS } from '../../lib/storage';
import { AppShell } from '../../components/bot/pi-chat/upstream';
import { PiChatProvider, RuntimeStatus } from '../../components/bot/pi-chat/PiChat';
import { NativeArtifact } from '../../components/bot/pi-chat/NativeArtifact';
import { WorkspaceControlsProvider } from '../../components/bot/pi-chat/WorkspaceControls';
import { configureWorkspace, nativeId, workspaceContext, type Row } from '../../components/bot/pi-chat/context';
import SchedulerPanel from './SchedulerPanel';
import InsightModal from '../../components/bot/InsightModal';

export default function ChatPage() {
    const { member } = useAuth();
    const [agents, setAgents] = useState<AgentInfo[]>([]), [agentId, setAgentId] = useState('');
    const [ready, setReady] = useState(false), [loaded, setLoaded] = useState(false), [revision, setRevision] = useState(0);
    const [selected, setSelected] = useState<Row | null>(null), [notice, setNotice] = useState('');
    const [scheduler, setScheduler] = useState(false), [analyzing, setAnalyzing] = useState(false), [insight, setInsight] = useState<InsightRecord | null>(null);
    const [analysisOpen, setAnalysisOpen] = useState(false), [analysisSource, setAnalysisSource] = useState<Row | null>(null);
    const [analysisProgress, setAnalysisProgress] = useState(''), [analysisError, setAnalysisError] = useState('');
    const analysisRequest = useRef(0), analysisBusy = useRef(false);
    const activeAgent = useRef(agentId), selectedRef = useRef(selected), navigationVersion = useRef(0);
    activeAgent.current = agentId;
    selectedRef.current = selected;
    useEffect(() => () => { navigationVersion.current++; analysisRequest.current++; }, []);

    useEffect(() => {
        let cancelled = false;
        setLoaded(false);
        void api.agents().then(list => {
            if (cancelled) return;
            setAgents(list);
            const wanted = new URLSearchParams(location.search).get('agent') ?? getStorage(STORAGE_KEYS.chatAgentId);
            setAgentId(list.find(agent => agent.id === wanted)?.id ?? list[0]?.id ?? '');
        }).catch(error => { if (!cancelled) setNotice(String(error)); })
            .finally(() => { if (!cancelled) setLoaded(true); });
        return () => { cancelled = true; };
    }, [member?.id]);

    useEffect(() => {
        if (!agentId) return;
        let cancelled = false;
        setReady(false);
        setSelected(null);
        setStorage(STORAGE_KEYS.chatAgentId, agentId);
        void api.piSessions().then(rows => {
            if (cancelled) return;
            const query = new URLSearchParams(location.search), explicit = query.get('session');
            const saved = explicit ?? getStorage(STORAGE_KEYS.chatSessionId);
            const row = rows.find(row => (explicit || row.agentId === agentId)
                && (nativeId(row.agentId ?? agentId, row.id) === saved || (row.agentId === agentId && row.id === saved)));
            // A linked Session identifies its Agent independently of a stale agent filter.
            if (explicit && row?.agentId && row.agentId !== agentId && agents.some(agent => agent.id === row.agentId)) {
                query.set('agent', row.agentId);
                history.replaceState(history.state, '', location.pathname + '?' + query);
                setAgentId(row.agentId);
                return;
            }
            query.set('agent', agentId);
            if (row?.agentId === agentId) { query.delete('cwd'); query.set('session', nativeId(agentId, row.id)); }
            else { query.delete('session'); query.set('cwd', '/workspace'); }
            history.replaceState(history.state, '', location.pathname + '?' + query);
            setReady(true);
        }).catch(error => { if (!cancelled) setNotice(String(error)); });
        return () => { cancelled = true; };
    }, [agentId, member?.id, agents]);

    const changeAgent = useCallback((id: string) => {
        if (id === activeAgent.current) return;
        navigationVersion.current++;
        const query = new URLSearchParams(location.search);
        query.delete('session'); query.delete('cwd'); query.set('agent', id);
        history.replaceState(history.state, '', location.pathname + '?' + query);
        setReady(false); setSelected(null); setAgentId(id);
    }, []);

    const openSession = useCallback(async (id: string) => {
        const version = ++navigationVersion.current, owner = member?.id;
        const rows = await api.piSessions();
        if (version !== navigationVersion.current || owner !== workspaceContext().userId) return;
        const target = rows.find(row => row.agentId && nativeId(row.agentId, row.id) === id);
        if (!target?.agentId) throw Error('父對話已不存在或無法存取。');
        if (!agents.some(agent => agent.id === target.agentId)) throw Error('父對話所屬代理人目前無法使用。');
        const query = new URLSearchParams(location.search);
        query.set('agent', target.agentId); query.set('session', id); query.delete('cwd');
        history.replaceState(history.state, '', location.pathname + '?' + query);
        setSelected(null);
        if (target.agentId !== activeAgent.current) { setReady(false); setAgentId(target.agentId); }
        else setRevision(value => value + 1);
    }, [agents, member?.id]);

    const agent = agents.find(agent => agent.id === agentId);
    if (agent && member) configureWorkspace({
        userId: member.id, agentId, agent: agent as Row, notify: setNotice, openSession,
        selected: row => {
            if (activeAgent.current !== agentId) return;
            if (selectedRef.current?.id !== row?.id) navigationVersion.current++;
            selectedRef.current = row;
            setSelected(row);
            if (row) setStorage(STORAGE_KEYS.chatSessionId, row.id);
        },
    });
    const analyze = async (target = selected, force = false) => {
        if (analysisBusy.current) { setAnalysisOpen(true); return; }
        if (!target?.platformSessionId) return;
        if (!force && insight && analysisSource?.id === target.id) { setAnalysisOpen(true); return; }
        const request = ++analysisRequest.current, owner = member?.id;
        const current = () => request === analysisRequest.current && owner === workspaceContext().userId;
        analysisBusy.current = true;
        setAnalysisSource(target); setInsight(null); setAnalysisError(''); setAnalysisProgress('正在準備分析…');
        setAnalysisOpen(true); setAnalyzing(true);
        let received = false;
        try {
            for await (const event of api.piSessionAnalyzeStream(target.platformSessionId)) {
                if (!current()) return;
                if (event.type === 'progress') setAnalysisProgress(event.message);
                else if (event.type === 'result') { received = true; setInsight(event.data); }
                else if (event.type === 'error') throw Error(event.message);
            }
            if (!received && current()) setAnalysisError('分析未回傳結果，請重試。');
        } catch (error) { if (current()) setAnalysisError(error instanceof Error ? error.message : '分析失敗，請重試。'); }
        finally { if (current()) { analysisBusy.current = false; setAnalyzing(false); } }
    };
    const canSchedule = !!(member?.is_admin || member?.permissions?.some(permission => permission.canSchedule));
    return <div className="pi-chat pi-workspace-page">
        {notice && <aside className="pi-workspace-notice" role="status"><span>{notice}</span><button aria-label="關閉通知" onClick={() => setNotice('')}>×</button></aside>}
        {member && <RuntimeStatus key={member.id + ':' + agentId} userId={member.id} />}
        {selected?.platformReadOnly && <aside className="ab-delegated-notice" role="note" aria-label="委派工作"><span className="ab-delegated-icon"><GitPullRequest size={15} /></span><div><strong>委派工作</strong><p>此處供檢視執行結果，後續指示請在父對話提出。</p></div>{selected.platformParentId && <button onClick={() => dispatchEvent(new CustomEvent('pi-workspace:select', { detail: { id: selected.platformParentId } }))}><ArrowUpLeft size={13} />回父對話</button>}</aside>}
        {ready && agent && member ? <WorkspaceControlsProvider value={{ agents, agentId, onAgentChange: changeAgent, canAnalyze: !!selected?.platformSessionId, analyzing, onAnalyze: () => void analyze(), canSchedule, onSchedule: () => setScheduler(true), voice: selected?.platformSessionId && !selected?.platformReadOnly ? { userId: member.id, sessionId: selected.platformSessionId, agentId: selected.platformAgentId } : undefined }}>
            <PiChatProvider key={member.id + ':' + agentId + ':' + revision} userId={member.id} renderFileCard={card => <NativeArtifact card={card} />}>
                <div className="pi-workspace-root"><AppShell /></div>
            </PiChatProvider>
        </WorkspaceControlsProvider> : <p className="p-4" role="status">{loaded && !agents.length ? '目前沒有可使用的代理人。' : '載入工作區…'}</p>}
        {scheduler && canSchedule && member && <SchedulerPanel key={member.id} member={member} selectedAgentId={agentId} onClose={() => setScheduler(false)} />}
        {analysisOpen && <InsightModal insight={insight} loading={analyzing} progress={analysisProgress} error={analysisError}
          sourceTitle={analysisSource?.name || analysisSource?.firstMessage || '未命名對話'}
          onClose={() => setAnalysisOpen(false)} onRetry={() => void analyze(analysisSource, true)} onPublish={async status => {
            if (!insight) return;
            const request = analysisRequest.current;
            await api.piSessionInsightPublish(insight.sessionId, status);
            if (request === analysisRequest.current) setAnalysisOpen(false);
        }} />}
    </div>;
}
