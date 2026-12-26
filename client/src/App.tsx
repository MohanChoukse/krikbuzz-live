import { Navigate, Route, Routes, useParams } from 'react-router-dom'
import './App.css'
import { useAuth } from './auth/useAuth'
import { PwaStatusBar } from './components/PwaStatusBar'
import { AdminRoute, GuestRoute, ProtectedRoute } from './components/ProtectedRoute'
import { AdminDashboardPage } from './pages/AdminDashboardPage'
import { DashboardPage } from './pages/DashboardPage'
import { LoginPage } from './pages/LoginPage'
import { MatchCentrePage } from './pages/MatchCentrePage'
import { SignupPage } from './pages/SignupPage'

function KeyedMatchCentre() {
  const { matchId = 'demo' } = useParams<{ matchId: string }>()
  return <MatchCentrePage key={matchId} />
}

function HomeRedirect() {
  const { user, isLoading } = useAuth()

  if (isLoading) {
    return <div className="screen-loading">Checking your session...</div>
  }

  return <Navigate to={user ? '/dashboard' : '/login'} replace />
}

export default function App() {
  return (
    <>
      <PwaStatusBar />
      <Routes>
        <Route element={<GuestRoute />}>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/signup" element={<SignupPage />} />
        </Route>
        <Route element={<ProtectedRoute />}>
          <Route path="/dashboard" element={<DashboardPage />} />
          <Route element={<AdminRoute />}>
            <Route path="/admin" element={<AdminDashboardPage />} />
          </Route>
        </Route>
        <Route path="/matches/:matchId" element={<KeyedMatchCentre />} />
        <Route path="/" element={<HomeRedirect />} />
        <Route path="*" element={<HomeRedirect />} />
      </Routes>
    </>
  )
}
