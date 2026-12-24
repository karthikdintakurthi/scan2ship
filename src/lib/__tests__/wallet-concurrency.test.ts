import type { NextRequest } from 'next/server'
import { verify } from 'jsonwebtoken'
import { CreditService } from '@/lib/credit-service'
import { rateLimit } from '@/lib/persistent-rate-limiter'
import { prisma } from '@/lib/prisma'

jest.mock('jsonwebtoken', () => ({ verify: jest.fn() }))
jest.mock('@/lib/prisma', () => ({ prisma: {
  client_credits: { findUnique: jest.fn(), createMany: jest.fn(), findUniqueOrThrow: jest.fn() },
  rate_limits: { deleteMany: jest.fn(), upsert: jest.fn() }
} }))

it('reads the winning balance when a concurrent grant initializes Wallet', async () => {
  const wallet = prisma.client_credits as unknown as Record<string, jest.Mock>
  wallet.findUnique.mockResolvedValue(null)
  wallet.createMany.mockResolvedValue({ count: 0 })
  wallet.findUniqueOrThrow.mockResolvedValue({ clientId: 'merchant', balance: 200 })
  expect(await CreditService.getClientCredits('merchant')).toMatchObject({ balance: 200 })
  expect(wallet.createMany).toHaveBeenCalledWith({
    data: [expect.objectContaining({ clientId: 'merchant' })], skipDuplicates: true
  })
})

it('uses the verified account and the atomic counter result to enforce the limit', async () => {
  const secret = process.env.JWT_SECRET
  process.env.JWT_SECRET = 'test-only'
  try {
    const counters = prisma.rate_limits as unknown as Record<string, jest.Mock>
    const request = {
      headers: new Headers({ authorization: 'Bearer synthetic-session', 'x-real-ip': '127.0.0.1' }),
      nextUrl: { pathname: '/api/credits' }
    } as unknown as NextRequest
    ;(verify as jest.Mock).mockReturnValueOnce({ userId: 'buyer' }).mockImplementationOnce(() => { throw new Error() })
    const expiresAt = new Date(Date.now() + 10000)
    counters.upsert.mockResolvedValueOnce({ count: 101, expiresAt }).mockResolvedValueOnce({ count: 1, expiresAt })
    expect(await rateLimit(request)).toMatchObject({ allowed: false, remaining: 0 })
    expect(counters.upsert.mock.calls[0][0]).toMatchObject({
      where: { key: 'api:user:buyer:/api/credits' }, update: { count: { increment: 1 } }
    })
    expect(await rateLimit(request)).toMatchObject({ allowed: true, remaining: 99 })
    expect(counters.upsert.mock.calls[1][0].where).toEqual({ key: 'api:ip:127.0.0.1' })
  } finally {
    if (secret === undefined) delete process.env.JWT_SECRET
    else process.env.JWT_SECRET = secret
  }
})
