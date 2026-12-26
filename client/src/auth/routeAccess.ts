import type { AuthUser } from './context'

export type RouteAccess = 'loading' | 'login' | 'denied' | 'allowed'

export function getProtectedRouteAccess(
  isLoading: boolean,
  user: AuthUser | null,
): RouteAccess {
  if (isLoading) return 'loading'
  return user ? 'allowed' : 'login'
}

export function getAdminRouteAccess(
  isLoading: boolean,
  user: AuthUser | null,
): RouteAccess {
  if (isLoading) return 'loading'
  if (!user) return 'login'
  return user.role === 'admin' ? 'allowed' : 'denied'
}
