import {
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { apiRequest } from '../lib/api'
import { AuthContext, type AuthContextValue, type AuthResponse, type AuthUser } from './context'

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [isLoading, setIsLoading] = useState(true)

  useEffect(() => {
    let active = true

    apiRequest<AuthResponse>('/auth/me')
      .then(({ user: currentUser }) => {
        if (active) setUser(currentUser)
      })
      .catch(() => {
        if (active) setUser(null)
      })
      .finally(() => {
        if (active) setIsLoading(false)
      })

    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    const handleUnauthorized = () => setUser(null)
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
        setUser(response.user)
        return response.user
      },
      async signup(name, email, password) {
        const response = await apiRequest<AuthResponse>('/auth/signup', {
          method: 'POST',
          body: JSON.stringify({ name, email, password }),
        })
        setUser(response.user)
        return response.user
      },
      async logout() {
        try {
          await apiRequest<{ success: boolean }>('/auth/logout', {
            method: 'POST',
          })
        } finally {
          setUser(null)
        }
      },
    }),
    [isLoading, user],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
