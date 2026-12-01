import { BrowserRouter, Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom'
import { useMemo } from 'react'
import { useAuth } from './context/AuthContext'
import { NavigationProvider } from './context/NavigationContext'
import { filterNavGroups, landingPath } from './lib/nav-permissions'
import { ProtectedRoute } from './components/ProtectedRoute'
import { NavBar } from './components/NavBar'
import { ALL_NAV, EXTRA_ROUTES, NAV_GROUPS } from './nav'
import LoginPage from './pages/bot/LoginPage'

/** App.tsx 內層需要 useLocation，抽出成子元件才能使用 BrowserRouter 提供的 context */
function ProtectedLayout() {
  const location = useLocation()
  const navigate = useNavigate()
  const { member } = useAuth()
  const groups = useMemo(() => filterNavGroups(NAV_GROUPS, member?.menuPermissions ?? [], member?.is_admin === true), [member])
  const isChat = location.pathname === '/chat'
  return (
    <NavigationProvider groups={groups} navigate={navigate} userId={member?.id ?? 'anonymous'}><div className={`agent-bot-layout${isChat ? ' is-workspace' : ''}`}>
      {!isChat && <NavBar />}
      <main className={isChat ? 'ab-workspace-main' : 'ab-platform-main'}>
        <Routes>
          <Route path="/" element={<Navigate to={landingPath(groups)} replace />} />
          {ALL_NAV.filter(n => n.element).map(n => (
            <Route
              key={n.to}
              path={n.to}
              element={
                n.menuKey || n.adminOnly
                  ? <ProtectedRoute menuKey={n.menuKey} adminOnly={n.adminOnly}>{n.element}</ProtectedRoute>
                  : n.element
              }
            />
          ))}
          {EXTRA_ROUTES.map(r => (
            <Route key={r.path} path={r.path} element={r.element} />
          ))}
        </Routes>
      </main>
    </div></NavigationProvider>
  )
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        {/* Public: Login */}
        <Route path="/login" element={<LoginPage />} />

        {/* Protected: all other routes */}
        <Route
          path="/*"
          element={
            <ProtectedRoute>
              <ProtectedLayout />
            </ProtectedRoute>
          }
        />
      </Routes>
    </BrowserRouter>
  )
}

