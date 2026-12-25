import type { NextRequest } from 'next/server'
import { BookingError } from '@/lib/booking-error'
import { POST as retry } from '@/app/api/orders/[id]/retry-delhivery/route'
import { POST } from '@/app/api/orders/[id]/fulfill/route'
import { authorizeUser } from '@/lib/auth-middleware'
import { delhiveryService } from '@/lib/delhivery'
import { prisma } from '@/lib/prisma'
import { WebhookService } from '@/lib/webhook-service'

jest.mock('next/server', () => ({
  NextResponse: class {
    static json(data: unknown, init: { status?: number } = {}) {
      return { status: init.status ?? 200, json: async () => data }
    }
  }
}))
jest.mock('@/lib/security-middleware', () => ({
  applySecurityMiddleware: async () => null, securityHeaders: jest.fn()
}))
jest.mock('@/lib/auth-middleware', () => ({
  authorizeUser: jest.fn(), UserRole: { CHILD_USER: 'child_user' }, PermissionLevel: { WRITE: 'write' }
}))
jest.mock('@/lib/delhivery', () => ({ delhiveryService: { createOrder: jest.fn() } }))
jest.mock('@/lib/webhook-service', () => ({ WebhookService: { triggerWebhooks: jest.fn() } }))
jest.mock('@/lib/prisma', () => ({ prisma: {
  orders: { updateMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
} }))

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>
const user = { id: 'operator', clientId: 'client-a', role: 'user' }
const order = { id: 42, clientId: user.clientId, courier_service: 'Delhivery', delhivery_api_error: 'Old error' }
const booking = { success: true, waybill_number: '123456', order_id: 'REF42' }
const saved = { tracking_id: '123456', delhivery_waybill_number: '123456', delhivery_order_id: 'REF42',
  delhivery_api_status: 'success', tracking_status: 'manifested', delhivery_api_error: null }

function fulfill() {
  return POST({} as NextRequest, { params: Promise.resolve({ id: '42' }) })
}

beforeEach(() => {
  jest.resetAllMocks()
  ;(authorizeUser as jest.Mock).mockResolvedValue({ user })
  db.orders.updateMany.mockResolvedValue({ count: 1 })
  db.orders.findUnique.mockResolvedValue(order)
  db.orders.update.mockImplementation(async ({ data }) => ({ ...order, ...data }))
  jest.mocked(delhiveryService.createOrder).mockResolvedValue(booking)
  jest.mocked(WebhookService.triggerWebhooks).mockResolvedValue(undefined)
})

it('saves a manual waybill', async () => {
  const response = await fulfill()
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ success: true, trackingId: '123456', waybillNumber: '123456' })
  expect(db.orders.findUnique).toHaveBeenCalledWith({ where: { id: 42, clientId: user.clientId } })
  expect(db.orders.update).toHaveBeenCalledTimes(1)
  const data = db.orders.update.mock.calls[0][0].data
  expect(data).toMatchObject(saved)
  expect(fetch).not.toHaveBeenCalled()
  expect(WebhookService.triggerWebhooks).toHaveBeenCalledWith('order.fulfilled', expect.anything(), user.clientId, 42)
})

it('returns the saved waybill even if webhook dispatch throws', async () => {
  jest.mocked(WebhookService.triggerWebhooks).mockRejectedValue(new Error('webhook unavailable'))
  const response = await fulfill()
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ success: true, trackingId: '123456', warnings: [
    expect.stringMatching(/webhook/)
  ] })
  expect(db.orders.update).toHaveBeenCalledTimes(1)
  expect(db.orders.update.mock.calls[0][0].data).toMatchObject(saved)
})

it.each(['success', 'shipped'])('returns the existing waybill without rebooking a %s order', async status => {
  db.orders.findUnique.mockResolvedValue({ ...order, ...saved, delhivery_api_status: status })
  const response = await fulfill()
  expect(await response.json()).toMatchObject({ success: true, trackingId: '123456', alreadyFulfilled: true })
  expect(delhiveryService.createOrder).not.toHaveBeenCalled()
  expect(db.orders.update).not.toHaveBeenCalled()
  expect(WebhookService.triggerWebhooks).not.toHaveBeenCalled()
})

it.each(['rejection', 'empty waybill'])('does not mark a carrier %s as success', async scenario => {
  if (scenario === 'rejection') jest.mocked(delhiveryService.createOrder).mockRejectedValue(new BookingError('Invalid pickup', 422))
  else jest.mocked(delhiveryService.createOrder).mockResolvedValue({ ...booking, waybill_number: ' ' })
  const response = await fulfill()
  expect(response.status).toBeGreaterThanOrEqual(400)
  expect(await response.json()).toMatchObject({ success: false })
  expect(db.orders.update.mock.calls[0][0].data).toMatchObject({ delhivery_api_status: scenario === 'rejection' ? 'failed' : 'unconfirmed' })
  expect(WebhookService.triggerWebhooks).not.toHaveBeenCalled()
})

it('reports the carrier number if saving it fails and skips follow-up integrations', async () => {
  db.orders.update.mockRejectedValue(new Error('database unavailable'))
  const response = await fulfill()
  expect(response.status).toBe(500)
  expect(await response.json()).toMatchObject({ success: false, error: expect.stringContaining('123456') })
  expect(WebhookService.triggerWebhooks).not.toHaveBeenCalled()
})

it('does not book for an unauthorized request', async () => {
  ;(authorizeUser as jest.Mock).mockResolvedValue({ response: { status: 401 } })
  expect((await fulfill()).status).toBe(401)
  expect(delhiveryService.createOrder).not.toHaveBeenCalled()
})

it('claims the order before booking, including when fulfill and retry race', async () => {
  let claimed = false
  db.orders.updateMany.mockImplementation(async ({ where, data }) => {
    expect(where).toMatchObject({ id: 42, clientId: user.clientId })
    expect(data.delhivery_api_status).toBe('booking')
    if (claimed) return { count: 0 }
    claimed = true
    return { count: 1 }
  })
  const results = await Promise.all([fulfill(), retry({} as NextRequest, { params: Promise.resolve({ id: '42' }) })])
  expect(results.map(r => r.status).sort()).toEqual([200, 409])
  expect(delhiveryService.createOrder).toHaveBeenCalledTimes(1)
  expect(db.orders.updateMany.mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(delhiveryService.createOrder).mock.invocationCallOrder[0])
})

it.each(['booking', 'unconfirmed'])('blocks both routes when status is %s', async status => {
  db.orders.findUnique.mockResolvedValue({ ...order, delhivery_api_status: status })
  expect((await fulfill()).status).toBe(409)
  expect((await retry({} as NextRequest, { params: Promise.resolve({ id: '42' }) })).status).toBe(409)
  expect(delhiveryService.createOrder).not.toHaveBeenCalled()
})

it('preserves an assigned tracking number even when the API status changes', async () => {
  db.orders.findUnique.mockResolvedValue({ ...order, tracking_id: 'AWB', delhivery_api_status: 'shipped' })
  expect(await (await fulfill()).json()).toMatchObject({ alreadyFulfilled: true, trackingId: 'AWB' })
  expect(delhiveryService.createOrder).not.toHaveBeenCalled()
})
