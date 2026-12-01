import type { LucideIcon } from 'lucide-react'
import { Bot, MessageSquare, UserCog, Trophy } from 'lucide-react'
import { lazy, Suspense, type ReactElement } from 'react'

// ── 頁面 ─────────────────────────────────────────
import AgentsPage from './pages/bot/AgentsPage'
import MembersPage from './pages/bot/MembersPage'
import LeaderboardPage from './pages/bot/LeaderboardPage'
const ChatPage = lazy(() => import('./pages/bot/ChatPage'))

export interface NavItem {
  to: string
  icon: LucideIcon
  label: string
  bar?: boolean
  element?: ReactElement
  menuKey?: string
  adminOnly?: boolean
}

export interface NavSubGroupDef {
  group: string
  children: NavItem[]
}

export type NavChild = NavItem | NavSubGroupDef

export interface NavGroupDef {
  group: string
  children: NavChild[]
}

export function isNavItem(item: NavChild): item is NavItem {
  return 'to' in item
}

export function flattenNavChildren(children: NavChild[]): NavItem[] {
  return children.flatMap(child => isNavItem(child) ? [child] : child.children)
}

export const NAV_GROUPS: NavGroupDef[] = [
  {
    group: 'BOT',
    children: [
      { to: '/agents', icon: Bot, label: '代理人', bar: true, element: <AgentsPage />, menuKey: 'agents' },
      { to: '/chat', icon: MessageSquare, label: '會話', bar: false, element: <Suspense fallback={<p className="p-4 text-th-text-3">載入工作區…</p>}><ChatPage /></Suspense>, menuKey: 'chat' },
      { to: '/leaderboard', icon: Trophy, label: '排行榜', bar: false, element: <LeaderboardPage />, menuKey: 'leaderboard' },
      { to: '/members', icon: UserCog, label: '會員', bar: false, element: <MembersPage />, menuKey: 'members', adminOnly: true },
    ],
  },
]

export const EXTRA_ROUTES: { path: string; element: ReactElement }[] = []

/** 所有 nav 項目攤平 */
export const ALL_NAV = NAV_GROUPS.flatMap(g => flattenNavChildren(g.children))

/** 所有已定義的 menuKey（供管理介面列出可選項） */
export const ALL_MENU_KEYS = Array.from(
  new Map(
    ALL_NAV.filter(n => n.menuKey).map(n => [n.menuKey!, { menuKey: n.menuKey!, label: n.label }]),
  ).values(),
)

