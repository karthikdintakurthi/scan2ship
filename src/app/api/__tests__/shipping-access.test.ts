import type { NextRequest } from 'next/server'
import { GET as loadShipment } from '@/app/api/tracking/delhivery/route'
import { POST as track } from '@/app/api/tracking/route'
import { POST as refresh } from '@/app/api/orders/refresh-statuses/route'
import { POST as edit } from '@/app/api/delhivery/update-order/route'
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
  orders: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
  pickup_locations: { findMany: jest.fn() }, user_sub_groups: { findFirst: jest.fn() },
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

it.each([undefined, '', '   '])('returns only the latest shipment summary for reference %p', async reference => {
  const mobile = '9000000000'
  const summary = { courier_service: 'DTDC', tracking_status: 'delivered', created_at: '2026-12-01' }
  db.orders.findFirst.mockResolvedValue(summary)
  const response = await track(request({ mobile: '+91 ' + mobile, reference }))
  expect(db.orders.findFirst).toHaveBeenCalledWith({
    where: { OR: [{ mobile }, { reseller_mobile: mobile }] },
    orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    select: { courier_service: true, tracking_status: true, created_at: true }
  })
  expect(await response.json()).toEqual({ success: true, data: summary })
  expect(db.orders.findMany).not.toHaveBeenCalled()
})

it('rejects invalid mobile numbers and malformed references before searching', async () => {
  const mobile = '9000000000'
  for (const body of [{}, { mobile: '123' }, { mobile, reference: 42 }, { mobile, reference: 'a'.repeat(129) }]) {
    expect((await track(request(body))).status).toBe(400)
  }
  expect(db.orders.findFirst).not.toHaveBeenCalled()
  expect(db.orders.findMany).not.toHaveBeenCalled()
})

it('returns 404 for missing orders and never falls back from an unmatched or ambiguous reference', async () => {
  const mobile = '9000000000'
  db.orders.findFirst.mockResolvedValue(null)
  expect((await track(request({ mobile }))).status).toBe(404)
  db.orders.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{}, {}])
  expect((await track(request({ mobile, reference: 'unknown' }))).status).toBe(404)
  expect((await track(request({ mobile, reference: 'duplicate' }))).status).toBe(404)
  expect(db.orders.findFirst).toHaveBeenCalledTimes(1)
})

it('matches both identifiers when a reference is supplied and limits results to shipment information', async () => {
  const mobile = '9000000000'
  db.orders.findMany.mockResolvedValue([{ tracking_id: 'AWB', clients: { companyName: 'Merchant' } }])
  const response = await track(request({ mobile, reference: ' REF42 ' }))
  const query = db.orders.findMany.mock.calls[0][0]
  expect(query.where.AND).toEqual([
    { OR: [{ mobile }, { reseller_mobile: mobile }] }, { OR: [{ reference_number: 'REF42' }, { tracking_id: 'REF42' }] }
  ])
  expect(Object.keys(query.select).sort()).toEqual(['clients', 'courier_service', 'created_at', 'tracking_id', 'tracking_status'])
  expect(await response.json()).toEqual({ success: true, data: { tracking_id: 'AWB', clientName: 'M••••t' } })
})

it.each([
  [null, 'Merchant'], ['  ', 'Merchant'], ['A', 'Merchant'], ['AB', 'A••••'],
  ['ABC', 'A••••'], ['  Test Shop  ', 'T••••p'], ['श्री स्टोर', 'श्री••••र'],
])('masks merchant %p without exposing the account holder on public tracking', async (companyName, expected) => {
  db.orders.findMany.mockResolvedValue([{
    clientId: 'client', clients: { companyName, name: 'Private Owner' }, mobile: '9000000000',
    created_at: new Date(), courier_service: 'manual', tracking_id: 'TEST',
  }])
  const result = await track(request({ mobile: '9000000000', view: 'orders' }))
  const { data } = await result.json()
  expect(data.ordersByClient[0].clientName).toBe(expected)
  expect(JSON.stringify(data)).not.toContain('Private Owner')
  expect(db.orders.findMany.mock.calls[0][0].select.clients.select).toEqual({ companyName: true })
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

it('loads authorized shipment events without putting pickup credentials in the URL', async () => {
  const query = { url: 'http://localhost/api/tracking/delhivery?waybill=123' } as NextRequest
  db.orders.findMany.mockResolvedValue([{ id: 42, pickup_location: 'stored', delhivery_waybill_number: '123' }])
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

it('checks the signed-in order scope and rejects a stale tracking ID before loading credentials', async () => {
  const query = { url: 'http://localhost/api/tracking/delhivery?waybill=old&orderId=42' } as NextRequest
  db.orders.findMany.mockResolvedValue([{ id: 42, pickup_location: 'stored', tracking_id: 'old', delhivery_waybill_number: '123' }])
  expect((await loadShipment(query)).status).toBe(404)
  expect(db.orders.findMany.mock.calls[0][0].where.AND).toEqual([
    { clientId: user.clientId, created_by: user.id }, expect.objectContaining({ id: 42 })
  ])
  expect(getDelhiveryApiKey).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('groups public tracking by merchant without returning private order or contact fields', async () => {
  const mobile = '9000000000'
  const row = {
    id: 42,
    clientId: 'c',
    clients: { name: 'name', companyName: 'Shop' },
    mobile,
    created_at: new Date(),
    courier_service: 'Delhivery',
    tracking_id: null,
    delhivery_waybill_number: 'TEST',
    tracking_status: 'delivered',
    address: 'private street',
    name: 'private person',
    package_value: 1000,
  }
  db.orders.findMany.mockResolvedValue([
    row,
    { ...row, id: 43, mobile: '9888888888', courier_service: 'DTDC_COD', tracking_id: ' ABC123 ' },
    { ...row, clientId: 'd', clients: { companyName: 'Second Shop' } },
  ])
  const result = await track(request({ mobile, view: 'orders' }))
  const { data } = await result.json()
  expect(data.ordersByClient).toHaveLength(2)
  expect(data.ordersByClient.map((group: { clientName: string }) => group.clientName)).toEqual(['S••••p', 'S••••p'])
  expect(data.ordersByClient[0].orders.map((o: { search_type: string }) => o.search_type)).toEqual([
    'customer',
    'reseller',
  ])
  expect(data.ordersByClient[0].orders[0]).toMatchObject({ id: 42, tracking_id: 'TEST' })
  expect(data.ordersByClient[0].orders[1]).toMatchObject({ id: 43, tracking_id: 'ABC123' })
  expect(db.orders.findMany.mock.calls[0][0].select.id).toBe(true)
  expect(Object.keys(data.ordersByClient[0].orders[0]).sort()).toEqual([
    'courier_service',
    'created_at',
    'id',
    'search_type',
    'tracking_id',
    'tracking_status',
  ])
  expect(JSON.stringify(data)).not.toMatch(/Shop|private|9000000000|9888888888|clientId/)
  expect(db.orders.findMany.mock.calls[0][0].where.OR).toEqual([
    { mobile: { in: expect.arrayContaining([mobile]) } },
    { reseller_mobile: { in: expect.arrayContaining([mobile]) } },
  ])
})
