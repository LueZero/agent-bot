import { useState, type ReactNode } from 'react'
import {
  AlertCircle,
  Bot,
  Brain,
  ChevronDown,
  ChevronUp,
  DatabaseZap,
  Loader2,
  MessageSquare,
  Wrench,
} from 'lucide-react'
import clsx from 'clsx'
import type { ChatMessage, HistoryContentBlock } from '../../lib/api'
import { delegationDisplayName } from '../../lib/delegation'

export interface LiveExecutionEvent {
  id: string
  type: 'thinking' | 'commentary' | 'final' | 'toolCall' | 'toolResult' | 'delegate' | 'compaction' | 'retry'
  name: string
  content?: string
  input?: Record<string, unknown>
  toolCallId?: string
  tokensBefore?: number
  tokensAfter?: number
  startedAt: number
  endedAt?: number
  isError?: boolean
}

interface TextRenderContext {
  presentation: 'commentary' | 'final'
  isLastText: boolean
}

interface AgentExecutionBlocksProps {
  message?: ChatMessage
  events?: LiveExecutionEvent[]
  isLive?: boolean
  renderText?: (text: string, context: TextRenderContext) => ReactNode
}

type ExecutionItem =
  | {
      id: string
      type: 'thinking'
      content: string
      active?: boolean
    }
  | {
      id: string
      type: 'text'
      content: string
      presentation: 'commentary' | 'final'
    }
  | {
      id: string
      type: 'toolCall' | 'delegate'
      name: string
      input?: unknown
      content?: string
      active?: boolean
    }
  | {
      id: string
      type: 'toolResult'
      name: string
      content: string
      rawBlocks?: HistoryContentBlock[]
      isError: boolean
    }
  | {
      id: string
      type: 'compaction'
      content?: string
      tokensBefore?: number
      tokensAfter?: number
      active?: boolean
      isError?: boolean
    }
  | {
      id: string
      type: 'retry'
      name: string
      content?: string
      active?: boolean
      isError?: boolean
    }
  | {
      id: string
      type: 'unknown'
      name: string
      value: unknown
    }

function JsonValue({ value }: { value: unknown }) {
  if (value === undefined) return null
  let text: string
  try {
    text = JSON.stringify(value, null, 2)
  } catch {
    text = String(value)
  }
  return <pre className="overflow-x-auto whitespace-pre-wrap break-all text-[10px] leading-relaxed text-th-text-3">{text}</pre>
}

function CollapsibleBlock({
  icon,
  title,
  summary,
  tone = 'normal',
  active = false,
  defaultExpanded = false,
  children,
}: {
  icon: ReactNode
  title: string
  summary?: string
  tone?: 'normal' | 'error'
  active?: boolean
  defaultExpanded?: boolean
  children: ReactNode
}) {
  const [expanded, setExpanded] = useState(defaultExpanded)
  return (
    <div className={clsx(
      'w-full min-w-0 overflow-hidden rounded-xl border bg-th-surface shadow-card transition-colors',
      tone === 'error' ? 'border-red-400/80' : 'border-th-border-2',
    )}>
      <button
        type="button"
        className="flex w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-left hover:bg-th-hover/70 hover:text-th-text"
        onClick={() => setExpanded(value => !value)}
      >
        <span className="flex flex-shrink-0 items-center justify-center">{icon}</span>
        <span className={clsx(
          'min-w-0 flex-shrink-0 text-[11px] font-semibold leading-5',
          tone === 'error' ? 'text-red-500' : 'text-th-text-2',
        )}>{title}</span>
        {active && <Loader2 size={11} className="flex-shrink-0 animate-spin text-amber-500" />}
        {!expanded && summary && (
          <>
            <span className="text-[10px] text-th-text-3">·</span>
            <span className="min-w-0 flex-1 truncate text-[10px] leading-5 text-th-text-3">{summary}</span>
          </>
        )}
        {expanded
          ? <ChevronUp size={12} className="ml-auto flex-shrink-0 text-th-text-3" />
          : <ChevronDown size={12} className="ml-auto flex-shrink-0 text-th-text-3" />}
      </button>
      {expanded && (
        <div className="min-w-0 overflow-hidden border-t border-th-border bg-th-surface-2 px-7 py-2">
          {children}
        </div>
      )}
    </div>
  )
}

function blockText(block: HistoryContentBlock): string {
  return typeof block.text === 'string'
    ? block.text
    : typeof block.thinking === 'string'
      ? block.thinking
      : ''
}

function oneLine(value: string, limit = 96): string {
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function toolArgumentSummary(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const args = value as Record<string, unknown>
  const candidate = args.path ?? args.filePath ?? args.command ?? args.query ?? args.pattern ?? args.url
  if (typeof candidate === 'string' && candidate.trim()) return oneLine(candidate)
  const firstPrimitive = Object.values(args).find(item => typeof item === 'string' || typeof item === 'number')
  return firstPrimitive === undefined ? undefined : oneLine(String(firstPrimitive))
}

function historyItems(message: ChatMessage): ExecutionItem[] {
  const blocks = message.blocks?.length
    ? message.blocks
    : message.content
      ? [{ id: `${message.id}:0`, type: 'text', contentIndex: 0, text: message.content }]
      : []

  if (message.role === 'toolResult') {
    return [{
      id: `${message.id}:result:${message.toolCallId ?? ''}`,
      type: 'toolResult',
      name: message.toolName || 'tool',
      content: message.content,
      rawBlocks: blocks,
      isError: message.isError === true,
    }]
  }

  if (message.role !== 'assistant') return []

  const presentation = message.presentation === 'commentary' ? 'commentary' : 'final'
  return blocks.map((block, index): ExecutionItem => {
    const id = typeof block.id === 'string'
      ? block.id
      : `${message.id}:${block.contentIndex ?? index}`

    if (block.type === 'thinking') {
      return { id, type: 'thinking', content: String(block.thinking ?? '') }
    }
    if (block.type === 'text') {
      return { id, type: 'text', content: String(block.text ?? ''), presentation }
    }
    if (block.type === 'toolCall') {
      const name = String(block.toolName ?? 'tool')
      const args = block.arguments && typeof block.arguments === 'object'
        ? block.arguments as Record<string, unknown>
        : undefined
      const delegateName = delegationDisplayName(name, args)
      return {
        id,
        type: delegateName ? 'delegate' : 'toolCall',
        name: delegateName ?? name,
        input: block.arguments,
      }
    }
    return { id, type: 'unknown', name: block.type, value: block }
  })
}

function liveItems(events: LiveExecutionEvent[], isLive: boolean): ExecutionItem[] {
  return events.map((event): ExecutionItem => {
    const active = isLive && !event.endedAt
    if (event.type === 'thinking') {
      return { id: event.id, type: 'thinking', content: event.content ?? '', active }
    }
    if (event.type === 'commentary' || event.type === 'final') {
      return {
        id: event.id,
        type: 'text',
        content: event.content ?? '',
        presentation: event.type,
      }
    }
    if (event.type === 'toolResult') {
      return {
        id: event.id,
        type: 'toolResult',
        name: event.name,
        content: event.content ?? '',
        isError: event.isError === true,
      }
    }
    if (event.type === 'compaction') {
      return {
        id: event.id,
        type: 'compaction',
        content: event.content,
        tokensBefore: event.tokensBefore,
        tokensAfter: event.tokensAfter,
        isError: event.isError,
        active,
      }
    }
    if (event.type === 'retry') {
      return {
        id: event.id,
        type: 'retry',
        name: event.name,
        content: event.content,
        isError: event.isError,
        active,
      }
    }
    return {
      id: event.id,
      type: event.type,
      name: event.name,
      input: event.input,
      content: event.content,
      active,
    }
  })
}

function defaultText(text: string, presentation: 'commentary' | 'final') {
  return (
    <div className="max-w-[82%] min-w-0 rounded-2xl rounded-tl-sm border border-th-border-2 bg-th-surface px-4 py-2.5 text-sm text-th-text shadow-card-md">
      {presentation === 'commentary' && (
        <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-sky-600 dark:text-sky-400">進度</p>
      )}
      <p className="whitespace-pre-wrap break-words">{text}</p>
    </div>
  )
}

export function AgentExecutionBlocks({
  message,
  events,
  isLive = false,
  renderText,
}: AgentExecutionBlocksProps) {
  const items = message
    ? historyItems(message)
    : liveItems(events ?? [], isLive)
  const lastTextIndex = items.reduce(
    (last, item, index) => item.type === 'text' ? index : last,
    -1,
  )

  if (items.length === 0) return null

  return (
    <div className="flex w-full min-w-0 flex-col items-start gap-1.5">
      {items.map((item, index) => {
        if (item.type === 'text') {
          if (!item.content.trim()) return null
          return (
            <div key={item.id} className="w-full min-w-0">
              {renderText
                ? renderText(item.content, {
                    presentation: item.presentation,
                    isLastText: index === lastTextIndex,
                  })
                : defaultText(item.content, item.presentation)}
            </div>
          )
        }

        if (item.type === 'thinking') {
          return (
            <CollapsibleBlock
              key={item.id}
              icon={<Brain size={13} className="text-violet-500" />}
              title="推理過程"
              summary={oneLine(item.content)}
              active={item.active}
              defaultExpanded={item.active}
            >
              <p className="max-h-72 min-w-0 overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-th-text-2">
                {item.content}
              </p>
            </CollapsibleBlock>
          )
        }

        if (item.type === 'toolCall' || item.type === 'delegate') {
          const isDelegate = item.type === 'delegate'
          const progress = item.content?.trim()
          return (
            <CollapsibleBlock
              key={item.id}
              icon={isDelegate
                ? <Bot size={13} className="text-sky-500" />
                : <Wrench size={13} className="text-amber-500" />}
              title={isDelegate ? `委派 · ${item.name}` : `呼叫工具 · ${item.name}`}
              summary={progress
                ? oneLine(progress.split('\n').filter(line => line.trim()).pop() ?? progress)
                : toolArgumentSummary(item.input)}
              active={item.active}
              defaultExpanded={item.type === 'delegate' && item.active}
            >
              <div className="space-y-2">
                {progress && (
                  <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-th-text-2">
                    {progress}
                  </p>
                )}
                <JsonValue value={item.input} />
              </div>
            </CollapsibleBlock>
          )
        }

        if (item.type === 'toolResult') {
          return (
            <CollapsibleBlock
              key={item.id}
              icon={item.isError
                ? <AlertCircle size={13} className="text-red-500" />
                : <Wrench size={13} className="text-emerald-500" />}
              title={`工具結果 · ${item.name}`}
              summary={`${item.isError ? '失敗' : '完成'}${item.content ? ` · ${oneLine(item.content)}` : ''}`}
              tone={item.isError ? 'error' : 'normal'}
            >
              <div className="space-y-2">
                {item.rawBlocks?.length
                  ? item.rawBlocks.map((block, blockIndex) => (
                      <div
                        key={typeof block.id === 'string' ? block.id : `${item.id}:${block.contentIndex ?? blockIndex}`}
                        className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-th-text-2"
                      >
                        {blockText(block) || <JsonValue value={block} />}
                      </div>
                    ))
                  : (
                      <p className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-th-text-2">
                        {item.content}
                      </p>
                    )}
              </div>
            </CollapsibleBlock>
          )
        }

        if (item.type === 'compaction') {
          const tokenSummary = item.tokensBefore
            ? `${(item.tokensBefore / 1000).toFixed(1)}k${item.tokensAfter !== undefined
              ? ` → ${(item.tokensAfter / 1000).toFixed(1)}k`
              : ''}`
            : undefined
          return (
            <CollapsibleBlock
              key={item.id}
              icon={<DatabaseZap size={13} className="text-teal-500" />}
              title="壓縮對話"
              summary={item.content ? oneLine(item.content) : tokenSummary}
              active={item.active}
              tone={item.isError ? 'error' : 'normal'}
            >
              <div className="space-y-1 text-[11px] text-th-text-2">
                {tokenSummary && <p className="font-mono">{tokenSummary}</p>}
                {item.content && <p className="whitespace-pre-wrap break-words">{item.content}</p>}
              </div>
            </CollapsibleBlock>
          )
        }

        if (item.type === 'retry') {
          return (
            <CollapsibleBlock
              key={item.id}
              icon={<AlertCircle size={13} className={item.isError ? 'text-red-500' : 'text-amber-500'} />}
              title={item.name}
              summary={item.content ? oneLine(item.content) : undefined}
              active={item.active}
              tone={item.isError ? 'error' : 'normal'}
            >
              {item.content && <p className="whitespace-pre-wrap break-words text-[11px] text-th-text-2">{item.content}</p>}
            </CollapsibleBlock>
          )
        }

        if (item.type !== 'unknown') return null
        return (
          <CollapsibleBlock
            key={item.id}
            icon={<MessageSquare size={13} className="text-th-text-3" />}
            title={item.name}
          >
            <JsonValue value={item.value} />
          </CollapsibleBlock>
        )
      })}
    </div>
  )
}
