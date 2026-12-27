import {
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { apiRequest, setSessionToken } from '../lib/api'
import { AuthContext, type AuthContextValue, type AuthResponse, type AuthUser } from './context'

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [isLoading, setIsLoading] = useState(true)

  useEffect(() => {
    let active = true

    apiRequest<AuthResponse>('/auth/me')
      .then(({ user: currentUser, token }) => {
        if (active) { setSessionToken(token); setUser(currentUser) }
      })
      .catch(() => {
        if (active) { setSessionToken(null); setUser(null) }
      })
      .finally(() => {
        if (active) setIsLoading(false)
      })

    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    const handleUnauthorized = () => { setSessionToken(null); setUser(null) }
    window.addEventListener('krikbuzz:unauthorized', handleUnauthorized)
    return () => window.removeEventListener('krikbuzz:unauthorized', handleUnauthorized)
  }, [])

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      isLoading,
      async login(email, password) {
        const response = await apiRequest<AuthResponse>('/auth/login', {
          method: 'POST',
          body: JSON.stringify({ email, password }),
        })
        setSessionToken(response.token)
        setUser(response.user)
        return response.user
      },
      async signup(name, email, password) {
        const response = await apiRequest<AuthResponse>('/auth/signup', {
          method: 'POST',
          body: JSON.stringify({ name, email, password }),
        })
        setSessionToken(response.token)
        setUser(response.user)
        return response.user
      },
      async logout() {
        try {
          await apiRequest<{ success: boolean }>('/auth/logout', {
            method: 'POST',
          })
        } finally {
          setSessionToken(null)
          setUser(null)
        }
      },
    }),
    [isLoading, user],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
