/** @jest-environment-options {"customExportConditions":["node","node-addons"]} */
import type { NextRequest } from 'next/server'
import bcrypt from 'bcryptjs'
import { POST } from '../auth/login/route'
import { prisma } from '@/lib/prisma'
import { loginAddress, loginSlots } from '@/lib/login-rate-limiter'
import { rateLimit } from '@/lib/persistent-rate-limiter'

jest.mock('next/server', () => ({
  NextResponse: class {
    headers = new Headers()
    static json(data: unknown, init: ResponseInit = {}) {
      const headers = new Headers()
      for (const [key, value] of Object.entries(init.headers ?? {})) headers.set(key, String(value))
      return { status: init.status ?? 200, json: async () => data, headers }
    }
  },
}))
jest.mock('@/lib/prisma', () => ({ prisma: {
  $queryRaw: jest.fn(), $transaction: jest.fn(), $executeRaw: jest.fn(),
  users: { findFirst: jest.fn() },
  sessions: { updateMany: jest.fn(), create: jest.fn() },
  rate_limits: { deleteMany: jest.fn(), upsert: jest.fn() },
} }))

const db = jest.mocked(prisma)
const email = 'test@example.test'
const valid = { email, password: 'test-password' }
const user = { email, password: 'stored', isActive: true, clients: { isActive: true } }
const original = process.env.VERCEL
function request(body: unknown = valid, headers: Record<string, string> = {}) {
  return {
    method: 'POST', headers: new Headers(headers), json: async () => body,
    cookies: { get: () => undefined },
  } as unknown as NextRequest
}

beforeEach(() => {
  process.env.VERCEL = '1'
  jest.resetAllMocks()
  db.$queryRaw.mockResolvedValueOnce([{ wait: 0 }]).mockResolvedValue([])
  db.$transaction.mockImplementation(async fn => fn(prisma))
})
afterEach(() => {
  if (original === undefined) delete process.env.VERCEL
  else process.env.VERCEL = original
})

it('ignores untrusted proxy headers, bearer tokens, cookies and invalid address lists', () => {
  const spoof = { 'x-real-ip': '192.0.2.10', 'x-forwarded-for': '192.0.2.11', authorization: 'Bearer other', cookie: 'auth-token=other' }
  const address = (ip: string) => loginAddress(request(valid, { ...spoof, 'x-vercel-forwarded-for': ip }))
  expect(address('192.0.2.5')).toBe('192.0.2.5')
  expect(address('::ffff:192.0.2.5')).toBe('192.0.2.5')
  expect(address('2001:0DB8:0::1')).toBe('2001:db8::1')
  expect(address('192.0.2.5, 192.0.2.6')).toBe('unknown')
  expect(address('fe80::1%en0')).toBe('unknown')
  expect(loginAddress(request(valid, spoof))).toBe('unknown')
  delete process.env.VERCEL
  expect(address('192.0.2.5')).toBe('unknown')
})

it('rejects an untrusted origin before charging a network or account', async () => {
  expect((await POST(request(valid, { origin: 'https://untrusted.invalid' }))).status).toBe(403)
  expect(db.$queryRaw).not.toHaveBeenCalled()
})

it.each([null, { ...valid, email: 'invalid' }, { ...valid, password: 'short' }])(
  'charges only the network for invalid input %j', async body => {
    expect((await POST(request(body))).status).toBe(400)
    expect(db.$queryRaw).toHaveBeenCalledTimes(1)
    expect(db.users.findFirst).not.toHaveBeenCalled()
  },
)

it.each(['network', 'account', 'transaction', 'record failure', 'user lookup'])(
  'fails closed without disclosing a database exception during %s', async stage => {
    const error = new Error('sensitive database detail')
    if (stage === 'network') db.$queryRaw.mockReset().mockRejectedValue(error)
    if (stage === 'account') db.$queryRaw.mockRejectedValue(error)
    if (stage === 'transaction') db.$transaction.mockRejectedValue(error)
    if (stage === 'record failure') db.$executeRaw.mockRejectedValue(error)
    if (stage === 'user lookup') db.users.findFirst.mockRejectedValue(error)
    const result = await POST(request())
    expect(result.status).toBe(503)
    expect(result.headers.get('retry-after')).toBe('10')
    expect(JSON.stringify(await result.json())).not.toContain(error.message)
    expect(db.sessions.create).not.toHaveBeenCalled()
    if (stage === 'network' || stage === 'account') expect(bcrypt.compare).not.toHaveBeenCalled()
  },
)

it.each([null, { ...user, isActive: false }, { ...user, password: null }, { ...user, clients: { isActive: false } }, user])(
  'uses one generic credential failure and records a failed attempt for account case %#', async record => {
    db.users.findFirst.mockResolvedValue(record as Awaited<ReturnType<typeof prisma.users.findFirst>>)
    const response = await POST(request())
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Invalid email or password' })
    expect(bcrypt.compare).toHaveBeenCalledTimes(1)
    expect(db.$executeRaw).toHaveBeenCalledTimes(1)
    expect(db.sessions.create).not.toHaveBeenCalled()
  },
)

it('blocks before looking up a locked account and never extends the wait', async () => {
  db.$queryRaw.mockResolvedValue(loginSlots(email, 'test').map(key => ({ key, seconds: 416 })))
  const response = await POST(request())
  expect(response.status).toBe(429)
  expect(response.headers.get('retry-after')).toBe('416')
  expect(db.users.findFirst).not.toHaveBeenCalled()
  expect(db.$executeRaw).not.toHaveBeenCalled()
  expect(db.$transaction).not.toHaveBeenCalled()
})

it('rechecks a successful password when a fifth failure commits during comparison', async () => {
  db.users.findFirst.mockResolvedValue(user as unknown as Awaited<ReturnType<typeof prisma.users.findFirst>>)
  ;(bcrypt.compare as jest.Mock).mockResolvedValue(true)
  db.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ lock: 1 }])
    .mockResolvedValue(loginSlots(email, 'test').map(key => ({ key, seconds: 45 })))
  const response = await POST(request())
  expect(bcrypt.compare).toHaveBeenCalledWith(valid.password, user.password)
  expect(response.status).toBe(429)
  expect(db.sessions.create).not.toHaveBeenCalled()
  expect(db.rate_limits.deleteMany).not.toHaveBeenCalled()
})

it.each([['auth', 5], ['api', 100], ['upload', 10], ['webhook', 20]] as const)(
  'preserves the separate %s limit at %i', async (type, limit) => {
    const counters = db.rate_limits.upsert as jest.Mock
    const expiresAt = new Date(Date.now() + 60000)
    counters.mockResolvedValueOnce({ count: limit, expiresAt }).mockResolvedValueOnce({ count: limit + 1, expiresAt })
    const req = request(valid, { 'x-real-ip': '192.0.2.10' })
    expect((await rateLimit(req, type)).allowed).toBe(true)
    expect((await rateLimit(req, type)).allowed).toBe(false)
    expect(counters.mock.calls[0][0].where.key).toBe(type + ':ip:192.0.2.10')
    expect(db.$queryRaw).not.toHaveBeenCalled()
  },
)
