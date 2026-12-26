import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AuthUser } from '../src/auth/context.ts'
import { getAdminRouteAccess, getProtectedRouteAccess } from '../src/auth/routeAccess.ts'

const fan: AuthUser = { id: 'fan-1', name: 'Fan', email: 'fan@example.test', role: 'fan' }
const admin: AuthUser = { id: 'admin-1', name: 'Admin', email: 'admin@example.test', role: 'admin' }

test('authenticated route waits for session and redirects missing users to login', () => {
  assert.equal(getProtectedRouteAccess(true, null), 'loading')
  assert.equal(getProtectedRouteAccess(false, null), 'login')
  assert.equal(getProtectedRouteAccess(false, fan), 'allowed')
})

test('admin route allows admins and denies fans', () => {
  assert.equal(getAdminRouteAccess(true, null), 'loading')
  assert.equal(getAdminRouteAccess(false, null), 'login')
  assert.equal(getAdminRouteAccess(false, fan), 'denied')
  assert.equal(getAdminRouteAccess(false, admin), 'allowed')
})
