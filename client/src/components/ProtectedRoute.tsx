import { Link, Navigate, Outlet, useLocation } from 'react-router-dom'
import { useAuth } from '../auth/useAuth'
import { getAdminRouteAccess, getProtectedRouteAccess } from '../auth/routeAccess'

export function ProtectedRoute() {
  const { user, isLoading } = useAuth()
  const location = useLocation()

  const access = getProtectedRouteAccess(isLoading, user)
  if (access === 'loading') {
    return <div className="screen-loading">Checking your session...</div>
  }

  if (access === 'login') {
    return <Navigate to="/login" replace state={{ from: location }} />
  }

  return <Outlet />
}

export function AdminRoute() {
  const { user, isLoading } = useAuth()
  const location = useLocation()

  const access = getAdminRouteAccess(isLoading, user)
  if (access === 'loading') {
    return <div className="screen-loading">Checking your session...</div>
  }

  if (access === 'login') {
    return <Navigate to="/login" replace state={{ from: location }} />
  }

  if (access === 'denied') {
    return (
      <main className="access-denied">
        <p className="eyebrow">ADMIN ACCESS ONLY</p>
        <h1>You don’t have access to this page.</h1>
        <p>Sign in with an administrator account to open the control centre.</p>
        <Link className="dashboard-cta-link" to="/dashboard">Return to your dashboard</Link>
      </main>
    )
  }

  return <Outlet />
}

export function GuestRoute() {
  const { user, isLoading } = useAuth()

  if (isLoading) {
    return <div className="screen-loading">Checking your session…</div>
  }

  return user ? <Navigate to="/dashboard" replace /> : <Outlet />
}
