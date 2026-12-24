import type { NextRequest } from 'next/server'
import { GET as history, POST as submit } from '@/app/api/credits/verify-payment/route'
import { GET as pending, POST as decide } from '@/app/api/admin/credits/recharges/route'
import { authorizeSuperAdmin, authorizeUser } from '@/lib/auth-middleware'
import { prisma } from '@/lib/prisma'

jest.mock('next/server', () => ({
  NextResponse: class {
    static json(body: unknown, init: { status?: number } = {}) {
      return { status: init.status || 200, json: async () => body }
    }
  }
}))
jest.mock('@/lib/security-middleware', () => ({ applySecurityMiddleware: async () => null }))
jest.mock('@/lib/auth-middleware', () => ({
  authorizeUser: jest.fn(), authorizeSuperAdmin: jest.fn(), UserRole: { USER: 'user' },
  PermissionLevel: { WRITE: 'write', READ: 'read' }
}))
jest.mock('@/lib/prisma', () => ({ prisma: {
  $transaction: jest.fn(),
  credit_recharge_requests: { create: jest.fn(), findMany: jest.fn() },
  credit_transactions: { findFirst: jest.fn() }
} }))

const client = { clientId: 'merchant', id: 'buyer', email: 'buyer@example.test' }
const payment = { amount: 1000, transactionRef: 'RECHARGE-1', utrNumber: 'UTR 123456789012' }
const requests = prisma.credit_recharge_requests as unknown as Record<string, jest.Mock>
const tx = {
  credit_recharge_requests: { updateMany: jest.fn(), findUniqueOrThrow: jest.fn() },
  client_credits: { upsert: jest.fn() }, credit_transactions: { create: jest.fn() }
}
const request = (body: unknown) => ({ headers: new Headers(), json: async () => body }) as NextRequest
beforeEach(() => {
  jest.resetAllMocks()
  ;(authorizeUser as jest.Mock).mockResolvedValue({ user: client })
  ;(authorizeSuperAdmin as jest.Mock).mockResolvedValue({ user: { id: 'reviewer' } })
  ;(prisma.$transaction as jest.Mock).mockImplementation(fn => fn(tx))
  requests.create.mockResolvedValue({ id: 'req', status: 'pending' })
  tx.credit_recharge_requests.updateMany.mockResolvedValue({ count: 1 })
  tx.credit_recharge_requests.findUniqueOrThrow.mockResolvedValue({
    ...payment, clientId: client.clientId, clients: { companyName: 'Company' }, utrNumber: '123456789012'
  })
  tx.client_credits.upsert.mockResolvedValue({ balance: 1050 })
})

it('only queues a request for the authenticated merchant and never grants on submission', async () => {
  const response = await submit(request({ ...payment, clientId: 'other', status: 'approved' }))
  expect(response.status).toBe(202)
  expect(await response.json()).toMatchObject({ status: 'pending' })
  expect(requests.create.mock.calls[0][0].data).toEqual({
    requesterId: client.id, requesterEmail: client.email, clientId: client.clientId,
    amount: 1000, transactionRef: 'RECHARGE-1', utrNumber: '123456789012', paymentKey: '123456789012'
  })
  expect(prisma.$transaction).not.toHaveBeenCalled()
})

it.each([0, -1, 1.5, '100abc', null, 2147483648])('refuses invalid amount %j', async amount => {
  expect((await submit(request({ ...payment, amount }))).status).toBe(400)
  expect(requests.create).not.toHaveBeenCalled()
})

it('blocks previously credited and already submitted payments', async () => {
  ;(prisma.credit_transactions.findFirst as jest.Mock).mockResolvedValueOnce({ id: 'old' })
  expect((await submit(request(payment))).status).toBe(409)
  expect(requests.create).not.toHaveBeenCalled()
  requests.create.mockRejectedValueOnce({ code: 'P2002' })
  expect((await submit(request(payment))).status).toBe(409)
})

it('scopes history to the requester and tenant, and gates the full queue and decisions', async () => {
  await history(request({}))
  expect(requests.findMany.mock.calls[0][0].where).toEqual({ clientId: client.clientId, requesterId: client.id })
  ;(authorizeSuperAdmin as jest.Mock).mockResolvedValue({ user: null, response: { status: 403 } })
  expect((await pending(request({}))).status).toBe(403)
  expect((await decide(request({ id: 'req', decision: 'approved' }))).status).toBe(403)
  expect(prisma.$transaction).not.toHaveBeenCalled()
})

it('claims once, posts only the stored amount and records the reviewer and final balance', async () => {
  const input = { id: 'req', decision: 'approved', amount: 9999, clientId: 'other' }
  expect((await decide(request(input))).status).toBe(200)
  expect(tx.credit_recharge_requests.updateMany.mock.calls[0][0]).toMatchObject({
    where: { id: 'req', status: 'pending', requesterId: { not: 'reviewer' } },
    data: { status: 'approved', reviewerId: 'reviewer', reviewedAt: expect.any(Date) }
  })
  tx.credit_recharge_requests.updateMany.mockResolvedValueOnce({ count: 0 })
  expect((await decide(request(input))).status).toBe(409)
  expect(tx.client_credits.upsert).toHaveBeenCalledTimes(1)
  expect(tx.client_credits.upsert.mock.calls[0][0]).toMatchObject({
    where: { clientId: client.clientId }, update: { balance: { increment: 1000 }, totalAdded: { increment: 1000 } }
  })
  expect(tx.credit_transactions.create).toHaveBeenCalledTimes(1)
  expect(tx.credit_transactions.create.mock.calls[0][0].data).toMatchObject({
    type: 'ADD', userId: 'reviewer', clientName: 'Company', amount: 1000, balance: 1050, utrNumber: '123456789012'
  })
})

it('requires a reason and never grants credits on rejection', async () => {
  const input = { id: 'req', decision: 'rejected' }
  expect((await decide(request(input))).status).toBe(400)
  expect((await decide(request({ ...input, reason: 'No matching deposit' }))).status).toBe(200)
  expect(tx.credit_recharge_requests.updateMany.mock.calls[0][0].data).toMatchObject({
    status: 'rejected', reason: 'No matching deposit', paymentKey: null
  })
  expect(tx.client_credits.upsert).not.toHaveBeenCalled()
  expect(tx.credit_transactions.create).not.toHaveBeenCalled()
})

it('propagates ledger failure through the transaction for rollback', async () => {
  tx.credit_transactions.create.mockRejectedValueOnce(new Error('ledger unavailable'))
  const response = await decide(request({ id: 'req', decision: 'approved' }))
  expect(response.status).toBe(500)
  await expect((prisma.$transaction as jest.Mock).mock.results[0].value).rejects.toThrow('ledger unavailable')
})
