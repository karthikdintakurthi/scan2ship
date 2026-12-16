import type { NextRequest } from 'next/server'
import { GET } from '@/app/api/tracking/dtdc/route'
import { prisma } from '@/lib/prisma'
import { authorizeUser } from '@/lib/auth-middleware'
import { sealCredentials } from '@/lib/dtdc/credentials'

jest.mock('next/server', () => ({
  NextResponse: class {
    static json(data: unknown, init: { status?: number } = {}) {
      return { status: init.status ?? 200, json: async () => data }
    }
  }
}))
jest.mock('@/lib/security-middleware', () => ({ applySecurityMiddleware: async () => null }))
jest.mock('@/lib/auth-middleware', () => ({
  authorizeUser: jest.fn(), UserRole: { CHILD_USER: 'child_user' }, PermissionLevel: { READ: 'read' }
}))
jest.mock('@/lib/prisma', () => ({ prisma: {
  orders: { findUnique: jest.fn() },
  dtdc_bookings: { findUnique: jest.fn() },
  dtdc_accounts: { findFirst: jest.fn() },
  user_sub_groups: { findFirst: jest.fn() }
} }))

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>
const user = { id: 'operator', clientId: 'merchant', role: 'user' }
const order = { courier_service: 'dtdc', tracking_id: ' ABC123 ', pickup_location: 'shop' }
const request = { nextUrl: new URL('http://localhost/api/tracking/dtdc?orderId=42&waybill=IGNORE') } as NextRequest

function account(production: boolean) {
  const scope = { clientId: user.clientId, pickup: order.pickup_location, production }
  const credentials = sealCredentials(scope, {
    apiKey: 'booking-key', trackingToken: production ? 'live-token' : 'test-token'
  })
  return { ...scope, credentials, enabled: production }
}

beforeEach(() => {
  jest.resetAllMocks()
  ;(authorizeUser as jest.Mock).mockResolvedValue({ user })
  db.orders.findUnique.mockResolvedValue(order)
  db.dtdc_bookings.findUnique.mockResolvedValue(null)
  db.dtdc_accounts.findFirst.mockResolvedValue(account(true))
  jest.mocked(fetch).mockResolvedValue({
    ok: true, status: 200, json: async () => ({
      status: 'SUCCESS', statusFlag: true,
      trackHeader: { strShipmentNo: 'ABC123', strStatus: 'Delivered' }
    })
  } as Response)
})

it.each(['dtdc', 'DTDC_COD', 'dtdc_plus', ' DTDC Express ', 'dtdc_custom', 'dtdc_api'])(
  'tracks an unlinked %s order with the enabled pickup account and stored AWB', async courier_service => {
    db.orders.findUnique.mockResolvedValue({ ...order, courier_service })
    const response = await GET(request)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ success: true, data: { waybill: 'ABC123', current_status: 'Delivered' } })
    expect(db.dtdc_accounts.findFirst).toHaveBeenCalledWith({
      where: { clientId: 'merchant', pickup: 'shop', enabled: true }
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith('https://blktracksvc.dtdc.com/dtdc-api/rest/JSONCnTrk/getTrackDetails',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-access-token': 'live-token' }),
        body: JSON.stringify({ trkType: 'cnno', strcnno: 'ABC123', addtnlDtl: 'Y' })
      }))
  }
)

it('keeps the environment used to book the shipment after a pickup switches to production', async () => {
  db.orders.findUnique.mockResolvedValue({ ...order, courier_service: 'dtdc_api' })
  db.dtdc_bookings.findUnique.mockResolvedValue({ awb: 'ABC123', account: account(false) })
  expect((await GET(request)).status).toBe(200)
  expect(db.dtdc_bookings.findUnique).toHaveBeenCalledWith(expect.objectContaining({
    where: { orderId: 42, account: { clientId: 'merchant' } }
  }))
  expect(db.dtdc_accounts.findFirst).not.toHaveBeenCalled()
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining('dtdcstagingapi.dtdc.com/'),
    expect.objectContaining({ headers: expect.objectContaining({ 'x-access-token': 'test-token' }) }))
})

it('enforces client and child-user access before looking up credentials', async () => {
  ;(authorizeUser as jest.Mock).mockResolvedValue({ user: { ...user, role: 'child_user' } })
  db.user_sub_groups.findFirst.mockResolvedValue({ subGroups: { name: 'shipping' } })
  db.orders.findUnique.mockResolvedValue(null)
  expect((await GET(request)).status).toBe(404)
  expect(db.orders.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: {
    id: 42, clientId: 'merchant', OR: [{ sub_group: 'shipping' }, { created_by: 'operator' }]
  } }))
  expect(db.dtdc_bookings.findUnique).not.toHaveBeenCalled()
  expect(db.dtdc_accounts.findFirst).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it.each([{ courier_service: 'other_dtdc' }, { courier_service: 'delhivery' }, { tracking_id: ' ' }])(
  'rejects ineligible orders before tracking %j', async patch => {
    db.orders.findUnique.mockResolvedValue({ ...order, ...patch })
    expect((await GET(request)).status).toBe(404)
    expect(fetch).not.toHaveBeenCalled()
  }
)

it('does not use a different pickup when the order has no configured account', async () => {
  db.dtdc_accounts.findFirst.mockResolvedValue(null)
  expect((await GET(request)).status).toBe(422)
  expect(db.dtdc_accounts.findFirst).toHaveBeenCalledTimes(1)
  expect(fetch).not.toHaveBeenCalled()
})

it('never falls back to another account when the linked booking mismatches', async () => {
  db.dtdc_bookings.findUnique.mockResolvedValue({ awb: 'OTHER', account: account(false) })
  expect((await GET(request)).status).toBe(409)
  expect(db.dtdc_accounts.findFirst).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})
