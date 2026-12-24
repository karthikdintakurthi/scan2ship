import type { NextRequest } from 'next/server'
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
  orders: { findUnique: jest.fn(), update: jest.fn() },
  shopify_orders: { findFirst: jest.fn(), update: jest.fn() },
  shopify_integrations: { findMany: jest.fn() }
} }))

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>
const user = { id: 'operator', clientId: 'client-a', role: 'user' }
const order = { id: 42, clientId: user.clientId, courier_service: 'Delhivery', delhivery_api_error: 'Old error' }
const booking = { success: true, waybill_number: '123456', order_id: 'REF42' }
const saved = { tracking_id: '123456', delhivery_waybill_number: '123456', delhivery_order_id: 'REF42',
  delhivery_api_status: 'success', tracking_status: 'manifested', delhivery_api_error: null }
const linked = { id: 'link', shopifyOrderId: '987', syncData: { shop: { domain: 'shop.example' } } }

function fulfill() {
  return POST({} as NextRequest, { params: Promise.resolve({ id: '42' }) })
}

beforeEach(() => {
  jest.resetAllMocks()
  ;(authorizeUser as jest.Mock).mockResolvedValue({ user })
  db.orders.findUnique.mockResolvedValue(order)
  db.orders.update.mockImplementation(async ({ data }) => ({ ...order, ...data }))
  db.shopify_orders.findFirst.mockResolvedValue(null)
  jest.mocked(delhiveryService.createOrder).mockResolvedValue(booking)
  jest.mocked(WebhookService.triggerWebhooks).mockResolvedValue(undefined)
})

it('saves a manual waybill and checks the correct Shopify link even for non-Shopify orders', async () => {
  const response = await fulfill()
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ success: true, trackingId: '123456', waybillNumber: '123456' })
  expect(db.orders.findUnique).toHaveBeenCalledWith({ where: { id: 42, clientId: user.clientId } })
  expect(db.orders.update).toHaveBeenCalledTimes(1)
  const data = db.orders.update.mock.calls[0][0].data
  expect(data).toMatchObject(saved)
  expect(data).not.toHaveProperty('shopify_status')
  expect(db.shopify_orders.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: { clientId: user.clientId, scan2shipOrderId: 42 }
  }))
  expect(fetch).not.toHaveBeenCalled()
  expect(WebhookService.triggerWebhooks).toHaveBeenCalledWith('order.fulfilled', expect.anything(), user.clientId, 42)
})

it('returns the saved waybill even if Shopify lookup and webhook dispatch throw', async () => {
  db.shopify_orders.findFirst.mockRejectedValue(new Error('lookup unavailable'))
  jest.mocked(WebhookService.triggerWebhooks).mockRejectedValue(new Error('webhook unavailable'))
  const response = await fulfill()
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ success: true, trackingId: '123456', warnings: [
    expect.stringMatching(/Shopify/), expect.stringMatching(/webhook/)
  ] })
  expect(db.orders.update).toHaveBeenCalledTimes(1)
  expect(db.orders.update.mock.calls[0][0].data).toMatchObject(saved)
})

it('updates tracking for a linked shop using the same client', async () => {
  db.shopify_orders.findFirst.mockResolvedValue(linked)
  db.shopify_integrations.findMany.mockResolvedValue([{ shopDomain: 'shop.example', accessToken: 'test' }])
  jest.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({}) } as Response)
  expect((await fulfill()).status).toBe(200)
  expect(db.shopify_integrations.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { clientId: user.clientId, shopDomain: 'shop.example', isActive: true }
  }))
  expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/shop\.example\/.*\/orders\/987\.json$/),
    expect.objectContaining({ body: expect.stringContaining('123456') }))
  expect(db.orders.update.mock.calls[1][0].data).toMatchObject({ shopify_status: 'fulfilled', shopify_tracking_number: '123456' })
})

it('keeps a Shopify sync failure separate from the successful booking', async () => {
  db.shopify_orders.findFirst.mockResolvedValue({ ...linked, syncData: null })
  db.shopify_integrations.findMany.mockResolvedValue([])
  const response = await fulfill()
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ success: true, trackingId: '123456', warnings: [expect.stringMatching(/Shopify/)] })
  expect(fetch).not.toHaveBeenCalled()
  expect(db.orders.update.mock.calls[1][0].data).toMatchObject({ shopify_api_status: 'failed' })
  expect(WebhookService.triggerWebhooks).toHaveBeenCalled()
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
  if (scenario === 'rejection') jest.mocked(delhiveryService.createOrder).mockRejectedValue(new Error('Invalid pickup'))
  else jest.mocked(delhiveryService.createOrder).mockResolvedValue({ ...booking, waybill_number: ' ' })
  const response = await fulfill()
  expect(response.status).toBeGreaterThanOrEqual(400)
  expect(await response.json()).toMatchObject({ success: false })
  expect(db.orders.update.mock.calls[0][0].data).toMatchObject({ delhivery_api_status: 'failed' })
  expect(db.shopify_orders.findFirst).not.toHaveBeenCalled()
  expect(WebhookService.triggerWebhooks).not.toHaveBeenCalled()
})

it('reports the carrier number if saving it fails and skips follow-up integrations', async () => {
  db.orders.update.mockRejectedValue(new Error('database unavailable'))
  const response = await fulfill()
  expect(response.status).toBe(500)
  expect(await response.json()).toMatchObject({ success: false, error: expect.stringContaining('123456') })
  expect(db.shopify_orders.findFirst).not.toHaveBeenCalled()
  expect(WebhookService.triggerWebhooks).not.toHaveBeenCalled()
})

it('does not book for an unauthorized request', async () => {
  ;(authorizeUser as jest.Mock).mockResolvedValue({ response: { status: 401 } })
  expect((await fulfill()).status).toBe(401)
  expect(delhiveryService.createOrder).not.toHaveBeenCalled()
})
