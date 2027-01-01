/** @jest-environment node */
import type { NextRequest } from 'next/server'
import { POST } from './route'
import { prisma } from '@/lib/prisma'
import { trackDelhiveryOrder } from '../delhivery/carrier.server'
import { trackDtdcOrder } from '@/lib/dtdc/order-tracking'

jest.mock('next/server', () => ({
  NextResponse: class {
    static json(body: unknown, init: ResponseInit) {
      return { status: init.status, headers: init.headers, json: async () => body }
    }
  },
}))
jest.mock('@/lib/prisma', () => ({ prisma: { orders: { findMany: jest.fn() } } }))
jest.mock('@/lib/security-middleware', () => ({ applySecurityMiddleware: async () => null }))
jest.mock('../delhivery/carrier.server', () => ({ trackDelhiveryOrder: jest.fn() }))
jest.mock('@/lib/dtdc/order-tracking', () => ({ trackDtdcOrder: jest.fn() }))

const find = prisma.orders.findMany as jest.Mock
const order = {
  id: 77, clientId: 'client-a', courier_service: 'Delhivery', tracking_id: '00123',
  delhivery_waybill_number: null, pickup_location: 'Shop', tracking_status: 'in_transit',
}
const request = (extra = {}) => POST({
  json: async () => ({ trackingCode: '4821', awb: '00123', ...extra }),
} as NextRequest)
beforeEach(() => jest.resetAllMocks())

it.each(['Delhivery', 'dtdc_api'])('uses only the matched %s order and returns safe status data without OTP', async courier => {
  find.mockResolvedValue([{ ...order, courier_service: courier }])
  const live = {
    waybill: '00123', current_status: 'Delivered', current_location: 'Private street',
    origin: 'Private shop', destination: 'Private person', delivered_date: '2027-01-01T09:00:00Z',
    tracking_events: [{ status: 'Picked up', location: 'Private', remarks: 'Private', timestamp: '2026-12-31T00:00:00Z' },
      { status: 'Private delivery name', timestamp: 'Private' }],
  }
  ;(trackDelhiveryOrder as jest.Mock).mockResolvedValue({ data: live })
  ;(trackDtdcOrder as jest.Mock).mockResolvedValue(live)
  const response = await request({ clientId: 'other', orderId: 9, mobile: '9000000001' })
  expect(response.status).toBe(200)
  expect(response.headers).toEqual({ 'Cache-Control': 'private, no-store' })
  expect(find.mock.calls[0][0].where).toEqual({
    clients: { trackingCode: 4821, isActive: true },
    OR: [{ tracking_id: '00123' }, { delhivery_waybill_number: '00123' }],
  })
  if (courier === 'Delhivery') expect(trackDelhiveryOrder).toHaveBeenCalledWith('client-a', 'Shop', '00123')
  else expect(trackDtdcOrder).toHaveBeenCalledWith(77, 'client-a', 'Shop', '00123')
  expect(await response.json()).toEqual({
    awb: '00123', courier: courier === 'Delhivery' ? courier : 'DTDC', status: 'Delivered',
    delivered: '2027-01-01T09:00:00.000Z', pickup: null, expected: null,
    events: [{ status: 'Picked up', timestamp: '2026-12-31T00:00:00.000Z' }, { status: 'Shipment scanned', timestamp: null }],
  })
})

it('never calls a carrier on a missing, stale, ambiguous or malformed link', async () => {
  for (const awb of [null, '', 'pending', ['00123'], '0', 'A B']) expect((await request({ awb })).status).toBe(404)
  expect(find).not.toHaveBeenCalled()
  for (const rows of [[], [order, order], [{ ...order, delhivery_waybill_number: '456' }]]) {
    find.mockResolvedValueOnce(rows)
    expect((await request()).status).toBe(404)
  }
  expect(trackDelhiveryOrder).not.toHaveBeenCalled()
  expect(trackDtdcOrder).not.toHaveBeenCalled()
})

it('shows only saved status on a carrier outage, hiding custom courier and status text', async () => {
  find.mockResolvedValueOnce([order]).mockResolvedValueOnce([{ ...order, courier_service: 'Private shop', tracking_status: 'Private' }])
  ;(trackDelhiveryOrder as jest.Mock).mockRejectedValue(new Error('Private'))
  expect(await (await request()).json()).toEqual({ awb: '00123', courier: 'Delhivery', status: 'In transit', events: [], stored: true })
  expect(await (await request()).json()).toEqual({ awb: '00123', courier: null, status: 'Awaiting updates', events: [], stored: true })
})
