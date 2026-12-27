import { createContext } from 'react'

export interface AuthUser {
  id: string
  name: string
  email: string
  role: 'fan' | 'admin'
}

export interface AuthContextValue {
  user: AuthUser | null
  isLoading: boolean
  login: (email: string, password: string) => Promise<AuthUser>
  signup: (name: string, email: string, password: string) => Promise<AuthUser>
  logout: () => Promise<void>
}

export interface AuthResponse {
  success: boolean
  message: string
  token: string
  user: AuthUser
}

export const AuthContext = createContext<AuthContextValue | null>(null)
