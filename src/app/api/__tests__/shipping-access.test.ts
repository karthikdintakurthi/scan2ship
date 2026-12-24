import type { NextRequest } from 'next/server'
import { GET as loadShipment } from '@/app/api/tracking/delhivery/route'
import { POST as track } from '@/app/api/tracking/route'
import { POST as refresh } from '@/app/api/orders/refresh-statuses/route'
import { POST as edit } from '@/app/api/delhivery/update-order/route'
import { POST as notify } from '@/app/api/webhooks/delhivery/route'
import { prisma } from '@/lib/prisma'
import { authorizeUser } from '@/lib/auth-middleware'
import { getDelhiveryApiKey } from '@/lib/pickup-location-config'
import { delhiveryTrackingService } from '@/lib/delhivery-tracking'

jest.mock('next/server', () => ({
  NextResponse: class {
    static json(body: unknown, init: { status?: number } = {}) {
      return { status: init.status || 200, json: async () => body }
    }
  }
}))
jest.mock('@/lib/security-middleware', () => ({ applySecurityMiddleware: async () => null, securityHeaders: jest.fn() }))
jest.mock('@/lib/auth-middleware', () => ({
  authorizeUser: jest.fn(), UserRole: { CHILD_USER: 'child_user' }, PermissionLevel: { WRITE: 'write' }
}))
jest.mock('@/lib/pickup-location-config', () => ({ getDelhiveryApiKey: jest.fn() }))
jest.mock('@/lib/delhivery-tracking', () => ({ delhiveryTrackingService: {
  getBulkTrackingDetails: jest.fn(), mapStatusToInternal: (status: string) => status
} }))
jest.mock('@/lib/prisma', () => ({ prisma: {
  orders: { findUnique: jest.fn(), findMany: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
  pickup_locations: { findMany: jest.fn() }, user_sub_groups: { findFirst: jest.fn() },
  shopify_orders: { findFirst: jest.fn() }, shopify_integrations: { findMany: jest.fn() }
} }))

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>
const user = { id: 'staff', role: 'child_user', clientId: 'merchant' }
const request = (body: unknown, authorization = '') => ({
  headers: new Headers({ authorization }), json: async () => body
}) as NextRequest

beforeEach(() => {
  jest.resetAllMocks()
  ;(authorizeUser as jest.Mock).mockResolvedValue({ user })
})

it('requires both identifiers and limits public tracking to shipment information', async () => {
  const mobile = '9000000000'
  expect((await track(request({ mobile }))).status).toBe(400)
  expect(db.orders.findMany).not.toHaveBeenCalled()
  db.orders.findMany.mockResolvedValue([{ tracking_id: 'AWB', clients: { companyName: 'Merchant' } }])
  const response = await track(request({ mobile, reference: 'REF42' }))
  const query = db.orders.findMany.mock.calls[0][0]
  expect(query.where.AND).toEqual([
    { OR: [{ mobile }, { reseller_mobile: mobile }] }, { OR: [{ reference_number: 'REF42' }, { tracking_id: 'REF42' }] }
  ])
  expect(Object.keys(query.select).sort()).toEqual(['clients', 'courier_service', 'created_at', 'tracking_id', 'tracking_status'])
  expect(await response.json()).toEqual({ success: true, data: { tracking_id: 'AWB', clientName: 'Merchant' } })
})

it('checks child access before editing and never accepts a different waybill or pickup', async () => {
  db.orders.findUnique.mockResolvedValue({ clientId: user.clientId, pickup_location: 'stored',
    delhivery_waybill_number: '123', courier_service: 'Delhivery' })
  expect((await edit(request({ orderId: 42, waybill: '456' }))).status).toBe(404)
  expect(getDelhiveryApiKey).not.toHaveBeenCalled()
  expect(db.orders.findUnique.mock.calls[0][0].where).toEqual({ id: 42, created_by: user.id, clientId: user.clientId })
  jest.mocked(getDelhiveryApiKey).mockResolvedValue('test')
  jest.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ success: true }) } as Response)
  expect((await edit(request({ orderId: 42, waybill: '123', pickupLocation: 'wrong' }))).status).toBe(200)
  expect(getDelhiveryApiKey).toHaveBeenCalledWith('stored', user.clientId)
})

it('stops a mixed-access refresh before any carrier request', async () => {
  db.orders.findMany.mockResolvedValue([{ id: 1 }])
  expect((await refresh(request({ orderIds: [1, 2] }))).status).toBe(404)
  expect(db.orders.findMany.mock.calls[0][0].where).toMatchObject({ clientId: user.clientId, created_by: user.id })
  expect(delhiveryTrackingService.getBulkTrackingDetails).not.toHaveBeenCalled()
})

it('matches a reversed response by waybill across 51 orders, skipping missing and duplicate results', async () => {
  const orders = Array.from({ length: 51 }, (_, i) => ({
    id: i + 1, courier_service: 'Delhivery', tracking_id: String(i + 1), pickup_location: 'shop'
  }))
  db.orders.findMany.mockResolvedValue(orders)
  db.pickup_locations.findMany.mockResolvedValue([
    { value: 'other', delhiveryApiKey: 'wrong' }, { value: 'shop', delhiveryApiKey: 'right' }
  ])
  const replies = orders.slice(1).reverse().map(o => ({
    success: true, data: { tracking_id: o.tracking_id, status: o.id === 51 ? 'delivered' : 'in_transit' }
  }))
  replies.push(replies[1])
  ;(delhiveryTrackingService.getBulkTrackingDetails as jest.Mock).mockResolvedValue(replies)
  db.orders.updateMany.mockResolvedValue({ count: 1 })
  const response = await refresh(request({ orderIds: orders.map(o => o.id) }))
  expect(await response.json()).toMatchObject({ stats: { totalUpdated: 49, totalErrors: 2 } })
  expect(delhiveryTrackingService.getBulkTrackingDetails).toHaveBeenCalledWith(expect.any(Array), 'right')
  const writes = db.orders.updateMany.mock.calls.map(([arg]) => arg)
  expect(writes.filter(w => w.data.tracking_status === 'delivered').map(w => w.where.id)).toEqual([51])
  expect(writes.some(w => [1, 50].includes(w.where.id))).toBe(false)
})

it('requires authenticated carrier callbacks and a matching stored Shopify link', async () => {
  const prior = process.env.DELHIVERY_WEBHOOK_SECRET
  process.env.DELHIVERY_WEBHOOK_SECRET = 'test-secret'
  try {
    const body = { tracking_data: { awb: '123', order_id: '987', status: 'shipped' } }
    expect((await notify(request(body))).status).toBe(401)
    expect(db.orders.findMany).not.toHaveBeenCalled()
    db.orders.findMany.mockResolvedValue([{ id: 42, clientId: 'merchant' }])
    expect((await notify(request(body, 'Bearer test-secret'))).status).toBe(404)
    expect(db.shopify_orders.findFirst.mock.calls[0][0].where).toEqual({
      clientId: 'merchant', scan2shipOrderId: 42, shopifyOrderId: '987'
    })
    expect(fetch).not.toHaveBeenCalled()
    expect(db.orders.update).not.toHaveBeenCalled()
  } finally {
    if (prior === undefined) delete process.env.DELHIVERY_WEBHOOK_SECRET
    else process.env.DELHIVERY_WEBHOOK_SECRET = prior
  }
})

it('loads authorized shipment events without putting pickup credentials in the URL', async () => {
  const query = { url: 'http://localhost/api/tracking/delhivery?waybill=123' } as NextRequest
  db.orders.findMany.mockResolvedValue([{ id: 42, pickup_location: 'stored' }])
  jest.mocked(getDelhiveryApiKey).mockResolvedValue('private-test-key')
  jest.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({
    ShipmentData: [
      { Shipment: { AWB: '999', Status: { Status: 'Wrong' } } },
      { Shipment: { AWB: '123', Status: { Status: 'Delivered' }, Scans: [] } }
    ]
  }) } as Response)
  const response = await loadShipment(query)
  expect(await response.json()).toMatchObject({ success: true, data: { waybill: '123', status: 'Delivered' } })
  expect(db.orders.findMany.mock.calls[0][0].where.AND[0]).toEqual({ clientId: user.clientId, created_by: user.id })
  expect(fetch).toHaveBeenCalledWith('https://track.delhivery.com/api/v1/packages/json/?waybill=123',
    expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Token private-test-key' }) }))
})
