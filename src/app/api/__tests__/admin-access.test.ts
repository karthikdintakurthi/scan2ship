import type { NextRequest } from 'next/server'
import { authorizeUser } from '@/lib/auth-middleware'
import { POST as register } from '@/app/api/auth/register-user/route'
import { GET as listUsers } from '@/app/api/admin/users/route'
import { GET as listMappings } from '@/app/api/admin/cross-app-mappings/route'
import { DELETE as deleteMapping } from '@/app/api/admin/cross-app-mappings/[id]/route'
import { POST as grant, PUT as reset } from '@/app/api/admin/credits/[clientId]/route'
import { GET as queue } from '@/app/api/admin/credits/recharges/route'
import { PUT as editUser } from '@/app/api/users/[id]/route'
import { prisma } from '@/lib/prisma'

jest.mock('next/server', () => ({
  NextResponse: class {
    static json(body: unknown, init: { status?: number } = {}) {
      return { status: init.status || 200, json: async () => body }
    }
  }
}))
jest.mock('jsonwebtoken', () => ({ verify: () => ({ userId: 'staff' }) }))
jest.mock('@/lib/security-middleware', () => ({
  applySecurityMiddleware: async () => null, securityHeaders: jest.fn()
}))
jest.mock('@/lib/prisma', () => ({ prisma: {
  users: { findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn(), create: jest.fn(), update: jest.fn() },
  cross_app_mappings: { findMany: jest.fn(), delete: jest.fn() },
  credit_recharge_requests: { findMany: jest.fn() }, $transaction: jest.fn()
} }))

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>
function request(role?: string, body = {}) {
  db.users.findUnique.mockResolvedValue({
    id: 'staff', email: 'staff@example.test', role, isActive: true, clientId: 'tenant', clients: { id: 'tenant', isActive: true }
  })
  return {
    url: 'http://localhost/api/test', cookies: { get: () => undefined },
    headers: new Headers(role ? { authorization: 'Bearer test.session.token' } : {}),
    json: async () => body
  } as unknown as NextRequest
}

beforeEach(() => { jest.clearAllMocks() })

it('rejects missing authorization and explicitly invalid role configuration', async () => {
  expect((await register(request())).status).toBe(401)
  expect((await listMappings(request())).status).toBe(401)
  expect((await authorizeUser(request('user'), { requiredRole: undefined })).response?.status).toBe(403)
})

it.each(['child_user', 'user', 'client_admin'])('keeps %s out of platform operations', async role => {
  expect((await register(request(role))).status).toBe(403)
  expect((await listUsers(request(role))).status).toBe(403)
  expect((await listMappings(request(role))).status).toBe(403)
  expect((await deleteMapping(request(role), { params: Promise.resolve({ id: 'mapping' }) })).status).toBe(403)
  expect((await queue(request(role))).status).toBe(403)
  expect(db.users.create).not.toHaveBeenCalled()
  expect(db.users.findMany).not.toHaveBeenCalled()
  expect(db.cross_app_mappings.delete).not.toHaveBeenCalled()
  expect(db.credit_recharge_requests.findMany).not.toHaveBeenCalled()
})

it.each(['user', 'client_admin', 'super_admin'])('reserves direct wallet adjustments for the master admin (%s)', async role => {
  const params = Promise.resolve({ clientId: 'merchant' })
  expect((await grant(request(role), { params })).status).toBe(403)
  expect((await reset(request(role), { params })).status).toBe(403)
  expect(prisma.$transaction).not.toHaveBeenCalled()
})

it.each(['super_admin', 'master_admin'])('allows %s to review payments', async role => {
  db.credit_recharge_requests.findMany.mockResolvedValue([])
  expect((await queue(request(role))).status).toBe(200)
  expect(db.credit_recharge_requests.findMany.mock.calls[0][0].where).toEqual({ status: 'pending' })
})

it('keeps the master user list functional without returning passwords', async () => {
  db.users.findMany.mockResolvedValue([])
  db.users.count.mockResolvedValue(0)
  expect((await listUsers(request('master_admin'))).status).toBe(200)
  expect(db.users.findMany.mock.calls[0][0].omit).toEqual({ password: true })
})

it('blocks role and tenant changes from self-service edits', async () => {
  for (const fields of [{ role: 'super_admin' }, { role: 'client_admin', clientId: 'other' }]) {
    const response = await editUser(request('client_admin', { name: 'Test', email: 'staff@example.test', ...fields }),
      { params: Promise.resolve({ id: 'staff' }) })
    expect(response.status).toBe(403)
  }
  expect(db.users.update).not.toHaveBeenCalled()
})
