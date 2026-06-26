import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom'
import { ProtectedRoute } from './components/ProtectedRoute'
import { NavBar } from './components/NavBar'
import { NAV_GROUPS, EXTRA_ROUTES } from './nav'
import LoginPage from './pages/claw/LoginPage'

/** App.tsx 內層需要 useLocation，抽出成子元件才能使用 BrowserRouter 提供的 context */
function ProtectedLayout() {
  const location = useLocation()
  const isChat = location.pathname === '/chat'
  return (
    <div className="min-h-screen bg-th-bg transition-colors duration-200">
      <NavBar />
      <main className={`md:ml-60 min-h-screen flex flex-col min-w-0${isChat ? '' : ' pt-12 pb-[calc(4rem+env(safe-area-inset-bottom))]'} md:pt-0 md:pb-0`}>
        <Routes>
          {/* 預設跳轉到 /agents */}
          <Route path="/" element={<Navigate to="/agents" replace />} />
          {NAV_GROUPS.flatMap(g => g.children).filter(n => n.element).map(n => (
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
    </div>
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

