import type { NextRequest } from 'next/server'
import { DELETE as bulk } from '@/app/api/orders/route'
import { DELETE as single } from '@/app/api/orders/[id]/route'
import { authorizeUser } from '@/lib/auth-middleware'
import { prisma } from '@/lib/prisma'
import { sealCredentials } from '@/lib/dtdc/credentials'
import { getDelhiveryApiKey } from '@/lib/pickup-location-config'
import { getCatalogApiKey } from '@/lib/cross-app-auth'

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
  authorizeUser: jest.fn(), UserRole: { CHILD_USER: 'child_user' }, PermissionLevel: { DELETE: 'delete' }
}))
jest.mock('@/lib/analytics-service', () => ({}))
jest.mock('@/lib/credit-service', () => ({}))
jest.mock('@/lib/webhook-service', () => ({}))
jest.mock('@/lib/cross-app-auth', () => ({ getCatalogApiKey: jest.fn() }))
jest.mock('@/lib/pickup-location-config', () => ({ getDelhiveryApiKey: jest.fn() }))
jest.mock('@/lib/prisma', () => ({ prisma: {
  orders: { findMany: jest.fn(), delete: jest.fn() },
  clients: { findUnique: jest.fn() },
  dtdc_bookings: { findUnique: jest.fn() },
  dtdc_accounts: { findFirst: jest.fn() },
  user_sub_groups: { findFirst: jest.fn() }
} }))

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>
const user = { id: 'operator', clientId: 'client-alpha', role: 'user' }
const order = { id: 42, clientId: user.clientId, pickup_location: 'shop', courier_service: 'dtdc_api',
  tracking_id: 'D123', delhivery_waybill_number: null }
const delhivery = { ...order, courier_service: 'Delhivery', tracking_id: '123456' }
const dtdcReply = { status: 'OK', success: true, successConsignments: [{ success: true, reference_number: 'D123' }] }
const delhiveryReply = { status: true, waybill: '123456', remark: 'Shipment has been cancelled' }

function account(production: boolean) {
  const scope = { clientId: user.clientId, pickup: 'shop', production }
  return { ...scope, enabled: production, customerCode: 'CUSTOMER',
    credentials: sealCredentials(scope, { apiKey: production ? 'live-key' : 'test-key', trackingToken: 'never-send' }) }
}
function respond(data: unknown, status = 200) {
  jest.mocked(fetch).mockResolvedValueOnce({ ok: status === 200, status, json: async () => data } as Response)
}
function request(orderIds: unknown[] = [42]) {
  return { json: async () => ({ orderIds }) } as NextRequest
}
function deleteOne() {
  return single(request(), { params: Promise.resolve({ id: '42' }) })
}

beforeEach(() => {
  jest.resetAllMocks()
  ;(authorizeUser as jest.Mock).mockResolvedValue({ user })
  ;(getDelhiveryApiKey as jest.Mock).mockResolvedValue('del-key')
  db.orders.findMany.mockResolvedValue([order])
  db.orders.delete.mockImplementation(async ({ where }) => ({ ...where, products: null }))
  db.dtdc_bookings.findUnique.mockResolvedValue({ awb: 'D123', account: account(true) })
})

it.each([true, false])('cancels the exact linked DTDC booking on its original host (production=%s)', async production => {
  db.dtdc_bookings.findUnique.mockResolvedValue({ awb: 'D123', account: account(production) })
  respond(dtdcReply)
  const response = await deleteOne()
  expect(response.status).toBe(200)
  const host = production ? 'https://pxapi.dtdc.in' : 'https://alphademodashboardapi.shipsy.io'
  expect(fetch).toHaveBeenCalledWith(host + '/api/customer/integration/consignment/cancel', expect.objectContaining({
    method: 'POST', redirect: 'error', headers: expect.objectContaining({ 'api-key': production ? 'live-key' : 'test-key' }),
    body: JSON.stringify({ AWBNo: ['D123'], customerCode: 'CUSTOMER' })
  }))
  expect(db.dtdc_accounts.findFirst).not.toHaveBeenCalled()
  expect(db.orders.delete).toHaveBeenCalledWith(expect.objectContaining({ where: order }))
  expect(jest.mocked(fetch).mock.invocationCallOrder[0]).toBeLessThan(db.orders.delete.mock.invocationCallOrder[0])
  expect(JSON.stringify(await response.json())).not.toContain('key')
})

it.each(['dtdc', 'DTDC_COD', 'dtdc_plus'])('uses the active pickup for a manual %s slip', async courier_service => {
  db.orders.findMany.mockResolvedValue([{ ...order, courier_service }])
  db.dtdc_bookings.findUnique.mockResolvedValue(null)
  db.dtdc_accounts.findFirst.mockResolvedValue(account(true))
  respond(dtdcReply)
  expect((await bulk(request())).status).toBe(200)
  expect(db.dtdc_accounts.findFirst).toHaveBeenCalledWith({ where: { clientId: user.clientId, pickup: 'shop', enabled: true } })
})

it.each([
  null, {}, { ...dtdcReply, success: false }, { ...dtdcReply, status: 'FAILED' },
  { ...dtdcReply, successConsignments: [{ success: true, reference_number: 'OTHER' }] },
  { ...dtdcReply, successConsignments: [{ success: false, reference_number: 'D123' }] },
  { ...dtdcReply, successConsignments: [] }, { ...dtdcReply, failedConsignments: [{ reason: 'Not eligible' }] }
])('keeps the order and stock when DTDC does not confirm the AWB %j', async reply => {
  respond(reply)
  const response = await bulk(request())
  expect(response.status).toBe(409)
  expect((await response.json()).error).toMatch(/Order #42.*DTDC/)
  expect(db.orders.delete).not.toHaveBeenCalled()
  expect(getCatalogApiKey).not.toHaveBeenCalled()
})

it('exposes a carrier failure reason without echoing credentials', async () => {
  respond({ success: false, failedConsignments: [{ reason: 'Already dispatched CUSTOMER live-key' }] }, 400)
  const result = await (await deleteOne()).json()
  expect(result.error).toContain('Already dispatched')
  expect(JSON.stringify(result)).not.toMatch(/CUSTOMER|live-key/)
  expect(db.orders.delete).not.toHaveBeenCalled()
})

it('stops for mismatched or missing original bookings and missing waybills', async () => {
  db.dtdc_bookings.findUnique.mockResolvedValueOnce({ awb: 'different', account: account(true) })
    .mockResolvedValueOnce(null)
  expect((await deleteOne()).status).toBe(409)
  expect((await deleteOne()).status).toBe(409)
  for (const shipment of [order, delhivery]) {
    db.orders.findMany.mockResolvedValue([{ ...shipment, tracking_id: null }])
    expect((await bulk(request())).status).toBe(409)
  }
  expect(fetch).not.toHaveBeenCalled()
  expect(db.orders.delete).not.toHaveBeenCalled()
})

it('sends Delhivery the waybill and uses the full string client ID for the pickup key', async () => {
  db.orders.findMany.mockResolvedValue([delhivery])
  respond(delhiveryReply)
  expect((await deleteOne()).status).toBe(200)
  expect(getDelhiveryApiKey).toHaveBeenCalledWith('shop', 'client-alpha')
  expect(fetch).toHaveBeenCalledWith('https://track.delhivery.com/api/p/edit', expect.objectContaining({
    method: 'POST', headers: expect.objectContaining({ Authorization: 'Token del-key' }),
    body: JSON.stringify({ waybill: '123456', cancellation: 'true' })
  }))
  expect(db.orders.delete).toHaveBeenCalledTimes(1)
})

it.each([
  { status: false, remark: 'Already delivered' }, { success: true }, {},
  { ...delhiveryReply, waybill: '654321' }, { ...delhiveryReply, success: false },
  { status: 'Failure', error: 'Cancellation failed' }
])('does not treat Delhivery HTTP 200 as confirmation %j', async reply => {
  db.orders.findMany.mockResolvedValue([delhivery])
  respond(reply)
  expect((await deleteOne()).status).toBe(409)
  expect(db.orders.delete).not.toHaveBeenCalled()
})

it('never retries a timeout or deletes an order after failed authentication', async () => {
  db.orders.findMany.mockResolvedValue([delhivery])
  jest.mocked(fetch).mockRejectedValueOnce(new Error('timeout del-key'))
  const failed = await (await deleteOne()).json()
  expect(failed.error).toContain('No confirmation')
  expect(failed.error).not.toContain('del-key')
  expect(fetch).toHaveBeenCalledTimes(1)
  respond(delhiveryReply, 401)
  expect((await bulk(request())).status).toBe(409)
  expect(db.orders.delete).not.toHaveBeenCalled()
})

it('checks access for the complete selection before contacting any carrier', async () => {
  ;(authorizeUser as jest.Mock).mockResolvedValue({ user: { ...user, role: 'child_user' } })
  db.user_sub_groups.findFirst.mockResolvedValue(null)
  expect((await bulk(request([42, 43]))).status).toBe(404)
  expect(db.orders.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { clientId: user.clientId, created_by: user.id, id: { in: [42, 43] } }
  }))
  expect((await bulk(request([42, '42']))).status).toBe(400)
  expect((await bulk(request(['42oops']))).status).toBe(400)
  expect(fetch).not.toHaveBeenCalled()
  expect(db.orders.delete).not.toHaveBeenCalled()
})

it('reports partial success, retaining failed orders and restoring inventory only for deleted orders', async () => {
  db.orders.findMany.mockResolvedValue([order, { ...delhivery, id: 43 }, { ...order, courier_service: 'other', id: 44 }])
  db.orders.delete.mockImplementation(async ({ where }) => ({ ...where, products: where.id === 42 ? '[{"sku":"test"}]' : null }))
  ;(getCatalogApiKey as jest.Mock).mockResolvedValue({ catalogApiKey: 'test', catalogClientId: 'test' })
  db.clients.findUnique.mockResolvedValue({ slug: 'test' })
  respond(dtdcReply)
  respond({ data: { summary: { totalRestored: 1 } } })
  respond({ status: false, remark: 'Already delivered' })
  const response = await bulk(request([42, 43, 44]))
  const result = await response.json()
  expect(response.status).toBe(409)
  expect(result.deletedOrders.map((o: { id: number }) => o.id)).toEqual([42, 44])
  expect(result.error).toMatch(/#43.*Already delivered/)
  expect(getCatalogApiKey).toHaveBeenCalledTimes(1)
  expect(db.orders.delete).toHaveBeenCalledTimes(2)
  expect(jest.mocked(fetch).mock.invocationCallOrder[1]).toBeGreaterThan(db.orders.delete.mock.invocationCallOrder[0])
})

it('distinguishes local deletion failure after a confirmed cancellation', async () => {
  respond(dtdcReply)
  db.orders.delete.mockRejectedValueOnce(new Error('record changed'))
  const result = await (await deleteOne()).json()
  expect(result.error).toContain('carrier confirmed cancellation')
  expect(result.deletedCount).toBe(0)
  expect(getCatalogApiKey).not.toHaveBeenCalled()
})

it('blocks cancellations when credentials are unavailable or the pickup conflicts', async () => {
  db.dtdc_bookings.findUnique.mockResolvedValueOnce({ awb: 'D123', account: { ...account(true), credentials: 'broken' } })
    .mockResolvedValueOnce({ awb: 'D123', account: { ...account(true), pickup: 'elsewhere' } })
  expect((await deleteOne()).status).toBe(409)
  expect((await deleteOne()).status).toBe(409)
  db.orders.findMany.mockResolvedValue([delhivery])
  ;(getDelhiveryApiKey as jest.Mock).mockResolvedValue('')
  expect((await bulk(request())).status).toBe(409)
  expect(db.orders.delete).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('uses a stored Delhivery waybill only when it does not conflict with the tracking ID', async () => {
  db.orders.findMany.mockResolvedValueOnce([{ ...delhivery, delhivery_waybill_number: 'DIFFERENT' }])
    .mockResolvedValueOnce([{ ...delhivery, tracking_id: null, delhivery_waybill_number: '123456' }])
  expect((await deleteOne()).status).toBe(409)
  expect(fetch).not.toHaveBeenCalled()
  respond(delhiveryReply)
  expect((await deleteOne()).status).toBe(200)
  expect(db.orders.delete).toHaveBeenCalledTimes(1)
})
