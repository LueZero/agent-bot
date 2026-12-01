import { useState } from 'react';
import { AlertCircle, Loader2, RotateCcw, Sparkles } from 'lucide-react';
import type { InsightRecord } from '../../lib/api';
import { WorkspaceDialog } from './WorkspaceDialog';

export default function InsightModal({ insight, loading, progress, error, sourceTitle, onClose, onRetry, onPublish }: {
  insight: InsightRecord | null;
  loading: boolean;
  progress: string;
  error: string;
  sourceTitle: string;
  onClose(): void;
  onRetry(): void;
  onPublish(status: 'public' | 'private'): Promise<void>;
}) {
  const [publishing, setPublishing] = useState(false), [publishError, setPublishError] = useState('');
  const publish = async (status: 'public' | 'private') => {
    setPublishing(true); setPublishError('');
    try { await onPublish(status); }
    catch (failure) { setPublishError(failure instanceof Error ? failure.message : '無法儲存分析結果，請重試。'); }
    finally { setPublishing(false); }
  };
  return <WorkspaceDialog title="對話分析" onClose={onClose} className="ab-insight-dialog">
    <div className="ab-pane-scroll" aria-busy={loading}>
      <p className="ab-pane-source">分析對話：{sourceTitle}</p>
      {loading ? <div className="ab-pane-progress" role="status" aria-live="polite">
        <Loader2 size={24} className="animate-spin" aria-hidden="true" />
        <p>{progress || '正在準備分析…'}</p><small>關閉視窗後，仍可從工具列查看進度。</small>
      </div> : error ? <div className="ab-pane-message is-error" role="alert"><AlertCircle size={16} />{error}</div> : insight && <>
        <div className="ab-insight-heading"><Sparkles size={19} /><h3>{insight.title || '對話分析結果'}</h3>{insight.isPartial && <span className="ab-pane-badge">部分資料</span>}</div>
        <div className="ab-insight-meta"><span>代理人：{insight.agentsInvolved.join('、')}</span><span>對話輪次：{insight.turnCount}</span>{insight.a2aCount > 0 && <span>A2A 協作：{insight.a2aCount}</span>}</div>
        {insight.tags.length > 0 && <div className="ab-insight-tags">{insight.tags.map(tag => <span key={tag} className="ab-pane-badge">{tag}</span>)}</div>}
        {insight.summary && <section className="ab-insight-section"><h4>摘要</h4><p>{insight.summary}</p></section>}
        {insight.userPrompts.length > 0 && <section className="ab-insight-section"><h4>有效問法</h4><ul>{insight.userPrompts.map((prompt, i) => <li key={i}><p>{prompt.text}</p></li>)}</ul></section>}
        {insight.suggestedPrompts.length > 0 && <section className="ab-insight-section"><h4>建議問法</h4><ul>{insight.suggestedPrompts.map((prompt, i) => <li key={i}><p>{prompt.text}</p><p>{prompt.why}</p></li>)}</ul></section>}
        {insight.qaPatterns.length > 0 && <section className="ab-insight-section"><h4>問題應對模式</h4><ul>{insight.qaPatterns.map((pattern, i) => <li key={i}><p>{pattern.situation}</p><p>{pattern.approach}</p></li>)}</ul></section>}
      </>}
    </div>
    {publishError && <div className="ab-insight-publish-error"><div className="ab-pane-message is-error" role="alert"><AlertCircle size={16} />{publishError}</div></div>}
    <footer className="ab-pane-footer">
      {!loading && <button type="button" className="ab-button" disabled={publishing} onClick={() => { setPublishError(''); onRetry(); }}><RotateCcw size={13} />{error ? '重試分析' : '重新分析'}</button>}
      {insight && !loading && !error && <><button type="button" className="ab-button" disabled={publishing} onClick={() => void publish('private')}>僅自己</button>
        <button type="button" className="ab-button is-primary" disabled={publishing} onClick={() => void publish('public')}>{publishing ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}公開到排行榜</button></>}
      {(loading || error) && <button type="button" className="ab-button" onClick={onClose}>關閉</button>}
    </footer>
  </WorkspaceDialog>;
}
