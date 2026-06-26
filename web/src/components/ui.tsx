import { type ReactNode } from 'react'
import { type LucideIcon } from 'lucide-react'
import clsx from 'clsx'

/**
 * NanoClaw IoT — 工業科技 HUD 風格共用元件。
 * 設計語彙：深太空底色、電光藍主調、HUD 角飾、氖光描邊、等寬數據字型。
 */

export function Card({
  children,
  className,
  hud = false,
  glow = false,
}: {
  children: ReactNode
  className?: string
  /** 啟用 HUD 角框 */
  hud?: boolean
  /** 啟用氖光描邊 */
  glow?: boolean
}) {
  return (
    <div
      className={clsx(
        'relative rounded-2xl bg-th-surface border border-th-border',
        'shadow-card hover:shadow-card-md hover:border-th-border-2',
        'transition-all duration-300 p-5',
        hud && 'hud-frame',
        glow && 'neon-ring',
        className,
      )}
    >
      {children}
    </div>
  )
}

export function Badge({
  children,
  color = 'gray',
}: {
  children: ReactNode
  color?: 'green' | 'red' | 'yellow' | 'blue' | 'gray' | 'purple' | 'cyan'
}) {
  const colors: Record<string, string> = {
    green:  'bg-emerald-500/10 text-emerald-500 border-emerald-500/25 dark:text-emerald-400',
    red:    'bg-red-500/10 text-red-500 border-red-500/25 dark:text-red-400',
    yellow: 'bg-amber-500/10 text-amber-600 border-amber-500/25 dark:text-amber-400',
    blue:   'bg-sky-500/10 text-sky-600 border-sky-500/25 dark:text-sky-400',
    cyan:   'bg-cyan-500/10 text-cyan-600 border-cyan-500/25 dark:text-cyan-400',
    purple: 'bg-purple-500/10 text-purple-600 border-purple-500/25 dark:text-purple-400',
    gray:   'bg-th-subtle text-th-text-3 border-th-border',
  }
  return (
    <span
      className={clsx(
        'inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-bold tracking-[0.12em] uppercase border font-mono',
        colors[color],
      )}
    >
      {children}
    </span>
  )
}

const _spinnerSz: Record<number, string> = {
  4: 'h-4 w-4', 5: 'h-5 w-5', 6: 'h-6 w-6', 8: 'h-8 w-8', 10: 'h-10 w-10',
}
export function Spinner({ size = 5 }: { size?: number }) {
  return (
    <svg
      className={clsx('animate-spin text-th-primary', _spinnerSz[size] ?? 'h-5 w-5')}
      fill="none"
      viewBox="0 0 24 24"
    >
      <circle className="opacity-20" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
      <path className="opacity-80" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
    </svg>
  )
}

export function ProgressBar({ value, className }: { value: number; className?: string }) {
  const pct = Math.min(100, Math.max(0, value))
  const color =
    pct > 85 ? 'from-rose-500 to-red-600'
    : pct > 60 ? 'from-amber-400 to-orange-500'
    : 'from-th-primary to-[var(--th-accent)]'
  return (
    <div
      className={clsx(
        'relative w-full bg-th-subtle rounded-full h-1.5 overflow-hidden border border-th-border/50',
        className,
      )}
    >
      <div
        className={clsx(
          'h-full rounded-full bg-gradient-to-r transition-all duration-500',
          'shadow-[0_0_6px_-1px_currentColor]',
          color,
        )}
        style={{ width: `${pct}%` }}
      />
    </div>
  )
}

export function Button({
  children,
  onClick,
  variant = 'primary',
  size = 'md',
  disabled,
  className,
}: {
  children: ReactNode
  onClick?: () => void
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost' | 'outline'
  size?: 'sm' | 'md'
  disabled?: boolean
  className?: string
}) {
  const variants: Record<string, string> = {
    primary:
      'bg-gradient-to-r from-th-primary to-[var(--th-accent)] hover:from-th-primary-2 hover:to-th-primary ' +
      'text-white border-transparent shadow-glow-sm hover:shadow-glow-blue',
    secondary:
      'bg-th-surface hover:bg-th-hover text-th-text border border-th-border shadow-card',
    danger:
      'bg-gradient-to-r from-red-600 to-rose-600 hover:from-red-500 hover:to-rose-500 ' +
      'text-white border-transparent shadow-[0_4px_18px_-4px_rgba(239,68,68,.4)]',
    ghost:
      'hover:bg-th-hover text-th-text-2 hover:text-th-text border-transparent',
    outline:
      'bg-transparent hover:bg-th-primary/10 text-th-primary border border-th-primary/40 hover:border-th-primary/70',
  }
  const sizes: Record<string, string> = {
    sm: 'px-3 py-1.5 text-[12px] font-semibold gap-1.5 rounded-lg',
    md: 'px-4 py-2 text-sm font-semibold gap-2 rounded-xl',
  }
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={clsx(
        'inline-flex items-center justify-center font-medium tracking-wide',
        'transition-all duration-150 active:scale-[0.97]',
        'focus:outline-none focus-visible:ring-2 focus-visible:ring-th-primary/50 focus-visible:ring-offset-1 focus-visible:ring-offset-th-bg',
        'disabled:opacity-40 disabled:cursor-not-allowed disabled:active:scale-100',
        variants[variant],
        sizes[size],
        className,
      )}
    >
      {children}
    </button>
  )
}

export function StatusDot({ running }: { running: boolean }) {
  return (
    <span className="relative flex h-2 w-2 flex-shrink-0">
      <span
        className={clsx(
          'relative inline-flex rounded-full h-2 w-2',
          running
            ? 'bg-emerald-500 shadow-[0_0_6px_rgba(52,211,153,.6)]'
            : 'bg-th-text-3',
        )}
      />
    </span>
  )
}

export function SectionHeader({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <div className="flex items-center justify-between mb-4 pb-2.5 border-b border-th-border/50">
      <h2 className="text-[11px] font-bold text-th-text-3 uppercase tracking-[0.22em] font-mono flex items-center gap-2">
        <span className="w-[3px] h-3.5 rounded-sm bg-th-primary shadow-glow-sm" />
        <span>{title}</span>
      </h2>
      {action}
    </div>
  )
}

export function PageHeader({
  title,
  sub,
  action,
}: {
  title: string
  sub?: string
  action?: ReactNode
}) {
  return (
    <div className="flex items-start justify-between mb-6">
      <div>
        <h1 className="text-xl font-bold text-th-text tracking-tight leading-tight">{title}</h1>
        {sub && <p className="text-sm text-th-text-3 mt-1">{sub}</p>}
      </div>
      {action && <div className="flex-shrink-0 ml-4">{action}</div>}
    </div>
  )
}

export function ErrorBanner({ message }: { message: string }) {
  return (
    <div className="flex items-center gap-2.5 text-sm text-red-500 bg-red-500/8 border border-red-500/20 rounded-xl px-4 py-3 animate-fade-in">
      <span className="flex-shrink-0 w-1.5 h-1.5 rounded-full bg-red-500 shadow-[0_0_6px_rgba(239,68,68,.6)]" />
      <span>{message}</span>
    </div>
  )
}

export function InfoBanner({ message }: { message: string }) {
  return (
    <div className="flex items-center gap-2.5 text-sm text-th-primary bg-th-primary/8 border border-th-primary/20 rounded-xl px-4 py-3 animate-fade-in">
      <span className="flex-shrink-0 w-1.5 h-1.5 rounded-full bg-th-primary shadow-glow-sm" />
      <span>{message}</span>
    </div>
  )
}

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
}: {
  icon?: LucideIcon
  title: string
  description?: string
  action?: ReactNode
}) {
  return (
    <div className="flex flex-col items-center justify-center py-16 px-4 text-center">
      {Icon && (
        <div className="mb-4 rounded-2xl bg-th-hover/60 border border-th-border p-4">
          <Icon size={26} className="text-th-text-3" strokeWidth={1.5} />
        </div>
      )}
      <p className="text-sm font-semibold text-th-text-2">{title}</p>
      {description && <p className="mt-1.5 text-xs text-th-text-3 max-w-xs leading-relaxed">{description}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  )
}
