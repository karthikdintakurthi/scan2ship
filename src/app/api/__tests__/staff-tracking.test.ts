/** @jest-environment node */
import type { NextRequest } from 'next/server'
import { POST as search } from '../staff-tracking/route'
import { POST as dtdc } from '../staff-tracking/dtdc/route'
import { POST as delhivery } from '../staff-tracking/delhivery/route'
import { authorizeUser } from '@/lib/auth-middleware'
import { prisma } from '@/lib/prisma'
import { trackDtdcOrder } from '@/lib/dtdc/order-tracking'
import { trackDelhiveryOrder } from '../tracking/delhivery/carrier.server'
import { applySecurityMiddleware } from '@/lib/security-middleware'

jest.mock('next/server', () => ({
  NextResponse: class {
    static json(body: unknown, init: ResponseInit = {}) {
      return { status: init.status ?? 200, headers: init.headers, json: async () => body }
    }
  },
}))
jest.mock('@/lib/auth-middleware', () => ({
  authorizeUser: jest.fn(), UserRole: { CHILD_USER: 'child_user' }, PermissionLevel: { READ: 'read' },
}))
jest.mock('@/lib/security-middleware', () => ({ applySecurityMiddleware: jest.fn() }))
jest.mock('@/lib/prisma', () => ({ prisma: { orders: { findMany: jest.fn(), findUnique: jest.fn() } } }))
jest.mock('@/lib/dtdc/order-tracking', () => ({ trackDtdcOrder: jest.fn() }))
jest.mock('../tracking/delhivery/carrier.server', () => ({ trackDelhiveryOrder: jest.fn() }))

const mobile = '9000000001'
const request = (extra = {}) => ({
  headers: new Headers(), json: async () => ({
    mobile: '+91 ' + mobile, clientId: 'other', pickup: 'wrong', orderId: 42, awb: 'ABC123', ...extra,
  }),
}) as NextRequest
const scope = { clientId: 'mine', OR: [
  { mobile: { in: expect.arrayContaining([mobile]) } },
  { reseller_mobile: { in: expect.arrayContaining([mobile]) } },
] }
const order = {
  id: 42, clientId: 'mine', clients: { companyName: 'Test Shop' }, mobile: '9000000002',
  tracking_id: 'ABC123', courier_service: 'dtdc', created_at: new Date(), pickup_location: 'shop',
  address: 'private', created_by: 'colleague', sub_group: 'other group',
}
const result = {
  waybill: 'ABC123', current_status: 'Delivered', tracking_events: [
    { status: 'Delivered', location: 'Delhi', timestamp: '2026-12-01', remarks: 'private' },
  ],
}
beforeEach(() => {
  jest.resetAllMocks()
  ;(authorizeUser as jest.Mock).mockResolvedValue({
    user: { role: 'child_user', id: 'staff', clientId: 'mine', client: { id: 'mine' } },
  })
})

it.each([search, dtdc, delhivery])('requires login, active client and read permission before querying orders %#', async handler => {
  for (const status of [401, 403]) {
    ;(authorizeUser as jest.Mock).mockResolvedValueOnce({ user: null, response: { status } })
    expect((await handler(request())).status).toBe(status)
    expect(authorizeUser).toHaveBeenCalledWith(expect.anything(), {
      requiredRole: 'child_user', requiredPermissions: ['read'], requireActiveUser: true, requireActiveClient: true,
    })
  }
  ;(applySecurityMiddleware as jest.Mock).mockResolvedValueOnce({ status: 429 })
  expect((await handler(request())).status).toBe(429)
  expect(prisma.orders.findMany).not.toHaveBeenCalled()
  expect(prisma.orders.findUnique).not.toHaveBeenCalled()
})

it('limits even a child user to the signed-in client while including other staff and subgroups', async () => {
  ;(prisma.orders.findMany as jest.Mock).mockResolvedValue([order, { ...order, mobile, id: 43 }])
  const response = await search(request({ page: 2 }))
  expect(prisma.orders.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: scope, skip: 100, take: 101 }))
  const body = await response.json()
  expect(body.data.ordersByClient[0]).toMatchObject({
    clientName: 'T••••p', orders: [{ search_type: 'reseller' }, { search_type: 'customer' }],
  })
  expect(JSON.stringify(body)).not.toMatch(/private|clientId|colleague|Test Shop|900000000/)
  expect(response.headers).toEqual({ 'Cache-Control': 'private, no-store' })
})

it.each([{ mobile: '123' }, { page: 0 }, { reference: 'ABC123' }, { view: 'summary' }])(
  'rejects invalid or unsupported lookups %j', async extra => {
    expect((await search(request(extra))).status).toBe(400)
    expect(prisma.orders.findMany).not.toHaveBeenCalled()
  },
)

it.each(['dtdc', 'delhivery'])('matches the stored mobile, client and waybill before fetching %s', async courier_service => {
  const track = courier_service === 'dtdc' ? dtdc : delhivery
  ;(prisma.orders.findUnique as jest.Mock).mockResolvedValueOnce(null).mockResolvedValue({ ...order, courier_service })
  expect((await track(request())).status).toBe(404)
  expect((await track(request({ awb: 'STALE' }))).status).toBe(404)
  expect(trackDelhiveryOrder).not.toHaveBeenCalled()
  expect(trackDtdcOrder).not.toHaveBeenCalled()
  ;(trackDtdcOrder as jest.Mock).mockResolvedValue(result)
  ;(trackDelhiveryOrder as jest.Mock).mockResolvedValue({ data: result })
  const response = await track(request())
  expect(prisma.orders.findUnique).toHaveBeenLastCalledWith(expect.objectContaining({ where: { id: 42, ...scope } }))
  if (courier_service === 'dtdc') expect(trackDtdcOrder).toHaveBeenCalledWith(42, 'mine', 'shop', 'ABC123')
  else expect(trackDelhiveryOrder).toHaveBeenCalledWith('mine', 'shop', 'ABC123')
  const body = await response.json()
  expect(body.data.current_status).toBe('Delivered')
  expect(JSON.stringify(body)).not.toMatch(/private|mine|shop/)
})
