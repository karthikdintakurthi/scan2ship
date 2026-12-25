import { GET, POST, PUT } from '@/app/api/courier-services/route'
import { authorizeUser } from '@/lib/auth-middleware'
import { prisma } from '@/lib/prisma'

jest.mock('next/server', () => ({
  NextResponse: class {
    static json(data: unknown, init: { status?: number } = {}) {
      return { status: init.status ?? 200, json: async () => data }
    }
  }
}))
jest.mock('@/lib/auth-middleware', () => ({
  authorizeUser: jest.fn(),
  UserRole: { CHILD_USER: 'child_user', USER: 'user' },
  PermissionLevel: { READ: 'read', WRITE: 'write' }
}))
jest.mock('@/lib/security-middleware', () => ({
  applySecurityMiddleware: async () => null,
  securityHeaders: jest.fn()
}))
jest.mock('@/lib/prisma', () => ({ prisma: {
  courier_services: { findMany: jest.fn(), update: jest.fn(), create: jest.fn() },
  clients: { findUnique: jest.fn() },
  dtdc_accounts: { findMany: jest.fn() },
  $transaction: jest.fn()
} }))

const auth = authorizeUser as jest.Mock
const services = prisma.courier_services
const transaction = prisma.$transaction as jest.Mock
const request = (data: unknown = {}) => ({
  json: async () => data,
  headers: new Map([['authorization', 'Bearer invalid-token']])
}) as never

beforeEach(() => {
  jest.clearAllMocks()
  auth.mockResolvedValue({ user: { clientId: 'client-a' } })
})

it.each([GET, POST, PUT])('rejects an invalid session before accessing courier data (%#)', async handler => {
  auth.mockResolvedValue({ user: null, response: { status: 401 } })
  expect((await handler(request({ name: 'Test', code: 'test', services: [{ id: 'test' }] }))).status).toBe(401)
  expect(services.findMany).not.toHaveBeenCalled()
  expect(services.create).not.toHaveBeenCalled()
  expect(services.update).not.toHaveBeenCalled()
})

it('preserves permission denials on courier updates', async () => {
  auth.mockResolvedValue({ user: null, response: { status: 403 } })
  expect((await PUT(request({ services: [{ id: 'test' }] }))).status).toBe(403)
  expect(auth).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    requiredRole: 'user', requiredPermissions: ['write']
  }))
  expect(transaction).not.toHaveBeenCalled()
})

it('returns the signed-in client’s services and DTDC pickups', async () => {
  ;(services.findMany as jest.Mock).mockResolvedValue([{ id: 's', name: 'DTDC', code: 'dtdc_api', isActive: true }])
  ;(prisma.dtdc_accounts.findMany as jest.Mock).mockResolvedValue([{ pickup: 'Main', production: false }])
  const response = await GET(request())
  expect(services.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { clientId: 'client-a' } }))
  expect(prisma.dtdc_accounts.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { clientId: 'client-a', enabled: true } }))
  expect(await response.json()).toMatchObject({ courierServices: [{ value: 'dtdc_api', dtdcPickups: [{ pickup: 'Main' }] }] })
})

it('creates services under the authenticated client and preserves rate fields', async () => {
  ;(services.create as jest.Mock).mockImplementation(({ data }) => data)
  const response = await POST(request({ clientId: 'client-b', name: 'Sample', code: 'sample', baseRate: '25.50' }))
  expect(response.status).toBe(200)
  expect(services.create).toHaveBeenCalledWith({ data: expect.objectContaining({ clientId: 'client-a', baseRate: 25.5 }) })
})

it('scopes all updates to the signed-in client in one transaction', async () => {
  ;(services.update as jest.Mock).mockImplementation(({ where }) => where)
  const response = await PUT(request({ services: [{ id: 'one' }, { id: 'two', clientId: 'client-b' }] }))
  expect(response.status).toBe(200)
  expect(transaction).toHaveBeenCalledTimes(1)
  expect(transaction).toHaveBeenCalledWith([{ id: 'one', clientId: 'client-a' }, { id: 'two', clientId: 'client-a' }])
})

it('reports an inaccessible service without revealing which client owns it', async () => {
  transaction.mockRejectedValueOnce({ code: 'P2025' })
  const response = await PUT(request({ services: [{ id: 'one' }, { id: 'inaccessible' }] }))
  expect(response.status).toBe(404)
  expect(await response.json()).toEqual({ error: 'Courier service not found' })
})
