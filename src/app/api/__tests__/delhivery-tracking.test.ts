/** @jest-environment node */
import type { NextRequest } from 'next/server'
import { POST } from '@/app/api/tracking/delhivery/public/route'
import { prisma } from '@/lib/prisma'
import { trackingOtpEnabled } from '@/lib/tracking-otp-config'
import { verifiedTrackingMobile } from '@/lib/tracking-otp'

jest.mock('@/lib/tracking-otp-config', () => ({ trackingOtpEnabled: jest.fn() }))
jest.mock('@/lib/tracking-otp', () => ({ verifiedTrackingMobile: jest.fn() }))
jest.mock('@/lib/security-middleware', () => ({ applySecurityMiddleware: async () => null }))
jest.mock('next/server', () => ({
  NextResponse: class {
    static json(data: unknown, init: ResponseInit = {}) {
      return { status: init.status ?? 200, headers: init.headers, json: async () => data }
    }
  }
}))
jest.mock('@/lib/prisma', () => ({ prisma: {
  clients: { findUnique: jest.fn() },
  orders: { findUnique: jest.fn() },
  pickup_locations: { findMany: jest.fn() }
} }))

const findOrder = prisma.orders.findUnique as jest.Mock
const findPickup = prisma.pickup_locations.findMany as jest.Mock
const mobile = '9876543210'
const order = {
  clientId: 'tenant-a', pickup_location: 'shop', courier_service: ' Delhivery ',
  delhivery_waybill_number: ' 123 ', tracking_id: 'old'
}
function request(overrides: object = {}) {
  return { headers: new Headers(), json: async () => ({
    orderId: 42, mobile: '+91 ' + mobile, awb: '123', ...overrides
  }) } as NextRequest
}
function carrier(shipment: object) {
  jest.mocked(fetch).mockResolvedValueOnce({
    ok: true, json: async () => ({ ShipmentData: [
      { Shipment: { AWB: '456', Status: { Status: 'Other shipment' } } },
      { Shipment: shipment }
    ] })
  } as Response)
}

beforeEach(() => {
  jest.resetAllMocks()
  findOrder.mockResolvedValue(order)
  findPickup.mockResolvedValue([{ delhiveryApiKey: 'secret-a' }])
})

it('uses the stored account and pickup, restricts phone scope, and sends only public fields newest first', async () => {
  jest.mocked(trackingOtpEnabled).mockReturnValue(true)
  jest.mocked(verifiedTrackingMobile).mockResolvedValue(true)
  carrier({
    AWB: 123, Status: { Status: 'In Transit', Instructions: 'Private notes', StatusLocation: 'Hub' },
    Origin: 'Delhi', Destination: 'Chennai', Consignee: { Name: 'Private recipient' },
    PickUpDate: '2026-01-01', ExpectedDeliveryDate: '2026-01-04',
    Scans: [
      { ScanDetail: { Scan: 'Picked up', ScannedLocation: 'Delhi', ScanDateTime: '2026-01-01T07:00:00' } },
      null,
      { ScanDetail: { Scan: 'Dispatched', ScannedLocation: 'Hub', ScanDateTime: '2026-01-02T01:00:00',
        Instructions: 'Private remarks', StatusCode: 'internal' } }
    ]
  })
  const req = request({ clientId: 'tenant-b', pickup_location: 'attacker', apiKey: 'override' })
  const response = await POST(req)
  expect(verifiedTrackingMobile).toHaveBeenCalledWith(req, mobile)
  const variants = { in: expect.arrayContaining([mobile, '+91' + mobile]) }
  expect(findOrder.mock.calls[0][0].where).toEqual({ id: 42, OR: [{ mobile: variants }, { reseller_mobile: variants }] })
  expect(findPickup.mock.calls[0][0]).toMatchObject({
    where: { clientId: 'tenant-a', value: { equals: 'shop', mode: 'insensitive' } }, take: 2
  })
  expect(fetch).toHaveBeenCalledWith('https://track.delhivery.com/api/v1/packages/json/?waybill=123',
    expect.objectContaining({ redirect: 'error', cache: 'no-store', headers: {
      Authorization: 'Token secret-a', Accept: 'application/json'
    } }))
  expect(response.headers).toEqual({ 'Cache-Control': 'private, no-store' })
  expect(await response.json()).toEqual({ success: true, data: {
    waybill: '123', current_status: 'In Transit', current_location: 'Hub',
    origin: 'Delhi', destination: 'Chennai', pickup_date: '2026-01-01',
    expected_delivery_date: '2026-01-04', delivered_date: null,
    tracking_events: [
      { status: 'Dispatched', location: 'Hub', timestamp: '2026-01-02T01:00:00' },
      { status: 'Picked up', location: 'Delhi', timestamp: '2026-01-01T07:00:00' }
    ]
  } })
})

it('keeps identically named pickups separate, supports imported orders and suppresses echoed credentials', async () => {
  findOrder.mockResolvedValueOnce(order).mockResolvedValueOnce({
    ...order, clientId: 'tenant-b', delhivery_waybill_number: null, tracking_id: '123'
  })
  findPickup.mockImplementation(({ where }) => [{ delhiveryApiKey: where.clientId === 'tenant-a' ? 'secret-a' : 'secret-b' }])
  for (const key of ['secret-a', 'secret-b']) {
    carrier({ AWB: '123', Origin: { key }, Destination: 'Token ' + key, Status: { Status: 'Delivered' } })
  }
  const replies = await Promise.all([POST(request()), POST(request({ orderId: 43 }))])
  expect(jest.mocked(fetch).mock.calls.map(([, init]) => init?.headers)).toEqual([
    expect.objectContaining({ Authorization: 'Token secret-a' }),
    expect.objectContaining({ Authorization: 'Token secret-b' })
  ])
  for (const reply of replies) {
    const body = await reply.json()
    expect(body.success).toBe(true)
    expect(JSON.stringify(body)).not.toMatch(/secret|tenant|shop/)
  }
})

it('requires fresh verification before reading any order when OTP is enabled', async () => {
  jest.mocked(trackingOtpEnabled).mockReturnValue(true)
  jest.mocked(verifiedTrackingMobile).mockResolvedValue(false)
  expect((await POST(request())).status).toBe(401)
  expect(findOrder).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it.each([{ orderId: 0 }, { mobile: 'invalid' }, { awb: '123,456' }, { awb: '123&token=x' }])(
  'rejects invalid or bulk requests %j', async values => {
    expect((await POST(request(values))).status).toBe(400)
    expect(findOrder).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  }
)

it('rejects wrong mobile scope, courier, stale tracking ID and arbitrary waybill before accessing keys', async () => {
  findOrder.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...order, courier_service: 'dtdc' })
  for (const awb of ['123', '123', 'old', '456']) expect((await POST(request({ awb }))).status).toBe(404)
  expect(findPickup).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('never borrows a different pickup key or forwards carrier errors or mismatched shipments', async () => {
  const fallback = { success: false, fallback: true }
  for (const keys of [[], [''], ['a', 'b']]) {
    findPickup.mockResolvedValueOnce(keys.map(delhiveryApiKey => ({ delhiveryApiKey })))
    expect(await (await POST(request())).json()).toEqual(fallback)
  }
  expect(fetch).not.toHaveBeenCalled()
  carrier({ AWB: '987', Status: { Status: 'Wrong customer' } })
  jest.mocked(fetch).mockRejectedValueOnce(new Error('Token secret-a'))
    .mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ key: 'secret-a' }) } as Response)
  for (let i = 0; i < 3; i++) expect(await (await POST(request())).json()).toEqual(fallback)
})

it('checks the verified client link and filters the live order by that client before calling the carrier', async () => {
  const req = { headers: new Headers(), json: async () => ({
    trackingCode: '4821', clientId: 'other', orderId: 42, mobile: '9876543210', awb: 'ABC123',
  }) } as NextRequest
  const findClient = prisma.clients.findUnique as jest.Mock
  findClient.mockResolvedValue({ id: 'tenant-a' })
  const findOrder = prisma.orders.findUnique as jest.Mock
  findOrder.mockResolvedValue(null)
  jest.mocked(trackingOtpEnabled).mockReturnValue(false)
  expect((await POST(req)).status).toBe(401)
  jest.mocked(trackingOtpEnabled).mockReturnValue(true)
  jest.mocked(verifiedTrackingMobile).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  expect((await POST(req)).status).toBe(401)
  expect(findOrder).not.toHaveBeenCalled()
  expect((await POST(req)).status).toBe(404)
  expect(findClient).toHaveBeenCalledWith({ where: { trackingCode: 4821, isActive: true }, select: { id: true } })
  expect(verifiedTrackingMobile).toHaveBeenCalledWith(req, '9876543210', { clientId: 'tenant-a', code: '4821' })
  expect(findOrder.mock.calls[0][0].where).toMatchObject({
    id: 42, clientId: 'tenant-a', clients: { isActive: true }, OR: expect.any(Array),
  })
  expect(fetch).not.toHaveBeenCalled()
})
