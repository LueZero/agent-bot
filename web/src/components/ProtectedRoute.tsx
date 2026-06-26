import { Navigate, useLocation } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'
import type { ReactNode } from 'react'

interface Props {
  children: ReactNode
  /** 需要 admin 才能存取 */
  adminOnly?: boolean
  /** 需要的 menuKey 權限（admin 不受限制） */
  menuKey?: string
}

export function ProtectedRoute({ children, adminOnly, menuKey }: Props) {
  const { member, isLoading } = useAuth()
  const location = useLocation()

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-th-bg">
        <div className="flex flex-col items-center gap-4 animate-fade-in">
          {/* 旋轉光環 */}
          <div className="relative w-12 h-12">
            <div className="absolute inset-0 rounded-full border-2 border-th-border" />
            <div className="absolute inset-0 rounded-full border-2 border-transparent border-t-th-primary animate-spin" />
          </div>
          <p className="text-xs font-mono tracking-[0.2em] uppercase text-th-text-3">Loading…</p>
        </div>
      </div>
    )
  }

  if (!member) {
    return <Navigate to="/login" state={{ from: location.pathname }} replace />
  }

  if (adminOnly && !member.is_admin) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-th-bg">
        <div className="text-center space-y-2 animate-fade-in">
          <p className="text-4xl font-bold font-mono text-th-text-3">403</p>
          <p className="text-sm font-semibold text-red-500">權限不足</p>
          <p className="text-xs text-th-text-3">此頁面需要管理員權限</p>
        </div>
      </div>
    )
  }

  // menuKey 權限檢查（admin 不受限制）
  if (menuKey && !member.is_admin) {
    if (!member.menuPermissions?.includes(menuKey)) {
      return (
        <div className="flex items-center justify-center min-h-screen bg-th-bg">
          <div className="text-center space-y-2 animate-fade-in">
            <p className="text-4xl font-bold font-mono text-th-text-3">403</p>
            <p className="text-sm font-semibold text-red-500">無頁面存取權限</p>
            <p className="text-xs text-th-text-3">請聯繫管理員開通此頁面</p>
          </div>
        </div>
      )
    }
  }

  return <>{children}</>
}
