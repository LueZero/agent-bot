import { useState, useEffect, useCallback } from 'react'
import { api, type InsightRecord } from '../../lib/api'
import {
  Trophy, ThumbsUp, Loader2, RefreshCw,
  ChevronDown, ChevronUp, Sparkles, Bot, Hash, Copy, Check,
  MessageSquare, Zap, BookOpen,
} from 'lucide-react'
// (Users removed — agent filter removed)
import clsx from 'clsx'

// ── Constants ─────────────────────────────────────────────────────────

const PAGE_SIZE = 20

// Podium colours — use static classes so Tailwind JIT keeps them
const PODIUM = [
  {
    border:  'border-yellow-400/50',
    title:   'text-yellow-500 dark:text-yellow-400',
    score:   'text-yellow-600 dark:text-yellow-400 bg-yellow-400/10 border-yellow-400/30',
    bar:     { background: 'linear-gradient(90deg,#f59e0b 0%,#d97706 60%,transparent 100%)' },
    badge:   { background: 'linear-gradient(135deg,#fbbf24,#d97706)', color: '#fff', boxShadow: '0 2px 8px #f59e0b55' },
    meta:    'bg-amber-500/5 border-amber-400/20',
  },
  {
    border:  'border-slate-400/40',
    title:   'text-slate-500 dark:text-slate-300',
    score:   'text-slate-500 dark:text-slate-300 bg-slate-400/10 border-slate-400/30',
    bar:     { background: 'linear-gradient(90deg,#94a3b8 0%,#64748b 60%,transparent 100%)' },
    badge:   { background: 'linear-gradient(135deg,#94a3b8,#64748b)', color: '#fff', boxShadow: '0 2px 8px #94a3b844' },
    meta:    'bg-slate-400/5 border-slate-400/20',
  },
  {
    border:  'border-orange-500/40',
    title:   'text-orange-600 dark:text-orange-400',
    score:   'text-orange-600 dark:text-orange-400 bg-orange-400/10 border-orange-400/30',
    bar:     { background: 'linear-gradient(90deg,#f97316 0%,#c2410c 60%,transparent 100%)' },
    badge:   { background: 'linear-gradient(135deg,#fb923c,#c2410c)', color: '#fff', boxShadow: '0 2px 8px #f9731644' },
    meta:    'bg-orange-500/5 border-orange-400/20',
  },
]
const MEDAL = ['🥇', '🥈', '🥉']

// ── CopyButton ────────────────────────────────────────────────────────

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation()
    await navigator.clipboard.writeText(text).catch(() => {})
    setCopied(true)
    setTimeout(() => setCopied(false), 1800)
  }

  return (
    <button
      onClick={handleCopy}
      title={copied ? '已複製！' : '複製此提問'}
      className={clsx(
        'flex-shrink-0 flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] font-medium border transition-all duration-150',
        copied
          ? 'bg-emerald-500/15 text-emerald-600 border-emerald-500/30 dark:text-emerald-400'
          : 'bg-transparent text-th-text-3 border-th-border hover:bg-th-primary/8 hover:text-th-primary hover:border-th-primary/30',
      )}
    >
      {copied ? <Check size={10} /> : <Copy size={10} />}
      {copied ? '已複製' : '複製'}
    </button>
  )
}

// ── LeaderboardCard ────────────────────────────────────────────────────

function LeaderboardCard({
  item, rank, onVote, voting,
}: {
  item: InsightRecord
  rank: number
  onVote: () => void
  voting: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const ri = rank - 1
  const pod = ri < 3 ? PODIUM[ri] : null

  return (
    <div className={clsx(
      'rounded-xl border bg-th-surface overflow-hidden transition-shadow duration-200',
      'hover:shadow-md',
      pod ? pod.border : 'border-th-border',
    )}>

      {/* colour bar */}
      {pod && <div className="h-[3px] w-full" style={pod.bar} />}

      {/* ── header ─────────────────────────────────────────────────── */}
      <div className="px-4 pt-3.5 pb-3 flex items-start gap-3">

        {/* rank badge */}
        <div
          className="flex-shrink-0 w-9 h-9 rounded-xl flex items-center justify-center text-base font-black border"
          style={pod
            ? pod.badge
            : { background: 'var(--th-hover)', borderColor: 'var(--th-border)', color: 'var(--th-text-3)', fontSize: '12px' }}
        >
          {ri < 3 ? MEDAL[ri] : rank}
        </div>

        {/* title + summary */}
        <div className="flex-1 min-w-0">
          <h3 className={clsx('text-sm font-semibold leading-snug truncate', pod ? pod.title : 'text-th-text')}>
            {item.title ?? '（未命名對話）'}
          </h3>
          {item.summary && (
            <p className="text-[11px] text-th-text-3 mt-1 line-clamp-2 leading-relaxed">
              {item.summary}
            </p>
          )}
          {/* tags inline */}
          {item.tags.length > 0 && (
            <div className="flex flex-wrap gap-1 mt-2">
              {item.tags.map(t => (
                <span key={t} className="inline-flex items-center gap-0.5 px-1.5 py-px text-[9px] font-semibold rounded-full bg-th-primary/10 text-th-primary border border-th-primary/20">
                  <Hash size={7} />{t}
                </span>
              ))}
            </div>
          )}
        </div>

        {/* score */}
        <div className={clsx(
          'flex-shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-bold border tabular-nums',
          pod ? pod.score : 'text-th-text-3 bg-th-hover border-th-border',
        )}>
          <Zap size={9} />
          {Number(item.score).toFixed(0)}
        </div>
      </div>

      {/* ── meta row ───────────────────────────────────────────────── */}
      <div className={clsx(
        'px-4 py-2 flex items-center gap-3 border-t text-[11px] text-th-text-3',
        pod ? pod.meta : 'bg-th-hover/30 border-th-border/60',
      )}>

        <div className="flex items-center gap-1">
          <Bot size={10} />
          <span>{item.agentsInvolved.join('·')}</span>
        </div>

        <div className="flex items-center gap-1">
          <MessageSquare size={10} />
          <span>{item.turnCount} 輪</span>
          {item.a2aCount > 0 && <span className="text-th-primary/80 ml-0.5">A2A×{item.a2aCount}</span>}
        </div>

        {(item.inputTokens > 0 || item.outputTokens > 0) && (
          <div className="flex items-center gap-1" title={`輸入 ${item.inputTokens.toLocaleString()} / 輸出 ${item.outputTokens.toLocaleString()} tokens`}>
            <Zap size={10} className="opacity-60" />
            <span className="tabular-nums">{((item.inputTokens + item.outputTokens) / 1000).toFixed(1)}K tok</span>
          </div>
        )}

        <span className="ml-auto">{new Date(item.createdAt).toLocaleDateString('zh-TW')}</span>

        <button
          onClick={onVote}
          disabled={voting}
          className="flex items-center gap-1 px-2 py-0.5 rounded-full border border-th-border hover:border-pink-400/60 hover:text-pink-500 hover:bg-pink-500/5 disabled:opacity-40 transition-colors"
        >
          {voting ? <Loader2 size={10} className="animate-spin" /> : <ThumbsUp size={10} />}
          {item.helpfulVotes}
        </button>

        <button
          onClick={() => setExpanded(v => !v)}
          className="flex items-center gap-0.5 hover:text-th-primary transition-colors"
        >
          {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          {expanded ? '收起' : '詳情'}
        </button>
      </div>

      {/* ── expanded ───────────────────────────────────────────────── */}
      {expanded && (
        <div className="border-t border-th-border/50 divide-y divide-th-border/30 bg-th-base/40">

          {item.userPrompts.length > 0 && (
            <section className="px-4 py-3.5">
              <div className="flex items-center gap-1.5 mb-2.5">
                <div className="w-5 h-5 rounded-md bg-th-primary/12 flex items-center justify-center">
                  <Sparkles size={11} className="text-th-primary" />
                </div>
                <span className="text-[10px] font-bold uppercase tracking-widest text-th-text-3">用戶問題</span>
              </div>
              <ol className="space-y-1.5 list-none">
                {item.userPrompts.map((p, i) => (
                  <li key={i} className="flex gap-2 text-xs text-th-text-2 leading-relaxed">
                    <span className="flex-shrink-0 w-4 h-4 mt-0.5 rounded-full bg-th-primary/10 text-th-primary text-[9px] font-bold flex items-center justify-center">
                      {i + 1}
                    </span>
                    {p.text}
                  </li>
                ))}
              </ol>
            </section>
          )}

          {item.suggestedPrompts.length > 0 && (
            <section className="px-4 py-3.5">
              <div className="flex items-center gap-1.5 mb-2.5">
                <div className="w-5 h-5 rounded-md bg-emerald-500/12 flex items-center justify-center">
                  <Zap size={11} className="text-emerald-500" />
                </div>
                <span className="text-[10px] font-bold uppercase tracking-widest text-th-text-3">建議更好的提問</span>
              </div>
              <ul className="space-y-2">
                {item.suggestedPrompts.map((p, i) => (
                  <li key={i} className="rounded-lg border border-th-border bg-th-surface px-3 py-2.5">
                    <div className="flex items-start gap-2">
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-semibold text-th-text leading-snug">{p.text}</p>
                        {p.why && (
                          <p className="text-[11px] text-th-text-3 mt-1 leading-relaxed">
                            <span className="text-emerald-600 dark:text-emerald-400 font-medium">為什麼：</span>{p.why}
                          </p>
                        )}
                      </div>
                      <CopyButton text={p.text} />
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {item.qaPatterns.length > 0 && (
            <section className="px-4 py-3.5">
              <div className="flex items-center gap-1.5 mb-2.5">
                <div className="w-5 h-5 rounded-md bg-violet-500/12 flex items-center justify-center">
                  <BookOpen size={11} className="text-violet-500" />
                </div>
                <span className="text-[10px] font-bold uppercase tracking-widest text-th-text-3">問答模式</span>
              </div>
              <ul className="space-y-2">
                {item.qaPatterns.map((p, i) => (
                  <li key={i} className="rounded-lg border border-th-border bg-th-surface px-3 py-2.5">
                    <p className="text-[11px] font-semibold text-violet-600 dark:text-violet-400">{p.situation}</p>
                    <p className="text-xs text-th-text mt-1 leading-relaxed">{p.approach}</p>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </div>
  )
}

// ── LeaderboardPage ────────────────────────────────────────────────────

export default function LeaderboardPage() {
  const [items, setItems]     = useState<InsightRecord[]>([])
  const [total, setTotal]     = useState(0)
  const [loading, setLoading] = useState(false)
  const [page, setPage]               = useState(0)
  const [votingId, setVotingId]       = useState<string | null>(null)

  const load = useCallback(async (p: number) => {
    setLoading(true)
    try {
      const res = await api.piLeaderboard({ limit: PAGE_SIZE, page: p })
      setItems(res.items as InsightRecord[])
      setTotal(res.total)
    } catch { /* ignore */ } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load(page) }, [load, page])

  const handleVote = async (id: string) => {
    setVotingId(id)
    try {
      await api.piLeaderboardVote(id)
      setItems(prev => prev.map(it => it.id === id ? { ...it, helpfulVotes: it.helpfulVotes + 1 } : it))
    } catch { /* ignore */ } finally {
      setVotingId(null)
    }
  }

  const totalPages = Math.ceil(total / PAGE_SIZE)

  return (
    <div className="h-full flex flex-col overflow-hidden bg-th-base">

      {/* ── Header ──────────────────────────────────────────────────── */}
      <div className="flex-shrink-0 bg-th-surface border-b border-th-border px-5 pt-4 pb-3 space-y-3">

        {/* Title row */}
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl flex items-center justify-center"
            style={{ background: 'linear-gradient(135deg,#fbbf2422,#d9770622)', border: '1px solid #f59e0b44' }}>
            <Trophy size={16} className="text-yellow-500" />
          </div>
          <div className="flex-1">
            <h1 className="text-sm font-bold text-th-text">對話洞察排行榜</h1>
            <p className="text-[11px] text-th-text-3">
              {loading
                ? '載入中…'
                : `共 ${total} 筆公開洞察`}
            </p>
          </div>
          <button
            onClick={() => load(page)}
            disabled={loading}
            className="p-1.5 rounded-lg hover:bg-th-hover text-th-text-3 hover:text-th-primary transition-colors disabled:opacity-40"
          >
            <RefreshCw size={14} className={clsx(loading && 'animate-spin')} />
          </button>
        </div>


      </div>

      {/* ── List ────────────────────────────────────────────────────── */}
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-2.5">

        {loading && items.length === 0 && (
          <div className="flex items-center justify-center h-40">
            <Loader2 size={20} className="animate-spin text-th-text-3" />
          </div>
        )}

        {!loading && items.length === 0 && (
          <div className="flex flex-col items-center justify-center h-52 text-th-text-3 gap-3">
            <div className="w-16 h-16 rounded-2xl bg-th-surface border border-th-border flex items-center justify-center">
              <Trophy size={28} className="opacity-25" />
            </div>
            <div className="text-center">
              <p className="text-sm font-semibold text-th-text-2">尚無公開的對話洞察</p>
              <p className="text-xs mt-1">完成對話分析後選擇「公開到排行榜」</p>
            </div>
          </div>
        )}

        <div className={clsx(loading && 'opacity-50 pointer-events-none')}>
          {items.map((item, idx) => (
            <div key={item.id} className={clsx(idx > 0 && 'mt-2.5')}>
              <LeaderboardCard
                item={item}
                rank={page * PAGE_SIZE + idx + 1}
                onVote={() => handleVote(item.id)}
                voting={votingId === item.id}
              />
            </div>
          ))}
        </div>
      </div>

      {/* ── Pagination ───────────────────────────────────────────────── */}
      {totalPages > 1 && (
        <div className="flex-shrink-0 flex items-center justify-center gap-2 py-3 border-t border-th-border bg-th-surface text-xs">
          <button
            onClick={() => setPage(p => Math.max(0, p - 1))}
            disabled={page === 0 || loading}
            className="px-3 py-1.5 rounded-lg border border-th-border text-th-text-2 bg-th-base hover:bg-th-hover disabled:opacity-30 transition-colors"
          >
            ← 上一頁
          </button>
          <span className="tabular-nums text-th-text-3 min-w-[56px] text-center">
            {page + 1} / {totalPages}
          </span>
          <button
            onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))}
            disabled={page >= totalPages - 1 || loading}
            className="px-3 py-1.5 rounded-lg border border-th-border text-th-text-2 bg-th-base hover:bg-th-hover disabled:opacity-30 transition-colors"
          >
            下一頁 →
          </button>
        </div>
      )}
    </div>
  )
}
