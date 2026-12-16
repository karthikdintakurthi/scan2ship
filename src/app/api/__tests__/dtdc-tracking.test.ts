import type { NextRequest } from 'next/server'
import { GET } from '@/app/api/tracking/dtdc/route'
import { PATCH, GET as getSettings } from '@/app/api/admin/dtdc/route'
import { prisma } from '@/lib/prisma'
import { authorizeUser, authorizeSuperAdmin } from '@/lib/auth-middleware'
import { readCredentials, sealCredentials } from '@/lib/dtdc/credentials'

jest.mock('next/server', () => ({
  NextResponse: class {
    static json(data: unknown, init: { status?: number } = {}) {
      return { status: init.status ?? 200, json: async () => data }
    }
  }
}))
jest.mock('@/lib/security-middleware', () => ({ applySecurityMiddleware: async () => null }))
jest.mock('@/lib/auth-middleware', () => ({
  authorizeSuperAdmin: jest.fn(), authorizeUser: jest.fn(), UserRole: { CHILD_USER: 'child_user' }, PermissionLevel: { READ: 'read' }
}))
jest.mock('@/lib/prisma', () => ({ prisma: {
  orders: { findUnique: jest.fn() },
  dtdc_bookings: { findUnique: jest.fn() },
  clients: { findUnique: jest.fn() },
  dtdc_accounts: { findFirst: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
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
  ;(authorizeSuperAdmin as jest.Mock).mockResolvedValue({ user: { ...user, role: 'super_admin' } })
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

describe('updating tracking on an existing pickup', () => {
  const scope = { clientId: 'merchant', pickup: 'shop', production: true }
  const patch = (trackingToken: string) => PATCH({
    json: async () => ({ ...scope, trackingToken, enabled: false, apiKey: 'ignore' })
  } as NextRequest)

  it('repairs a legacy live account and immediately tracks without switching to staging', async () => {
    const legacy = { apiKey: 'existing-key', username: 'legacy-id', password: 'legacy-password' }
    const live = { ...account(true), id: 'live', credentials: sealCredentials(scope, legacy as unknown as Parameters<typeof sealCredentials>[1]) }
    const staging = account(false)
    db.dtdc_accounts.findFirst.mockResolvedValue(live)
    db.dtdc_accounts.findUnique.mockResolvedValue(live)
    const missing = await GET(request)
    expect(missing.status).toBe(422)
    expect((await missing.json()).error).toMatch(/shop.*Production/)
    expect(fetch).not.toHaveBeenCalled()

    db.dtdc_accounts.updateMany.mockResolvedValue({ count: 1 })
    const response = await patch(' issued-live-token ')
    expect(response.status).toBe(200)
    expect(db.dtdc_accounts.findUnique).toHaveBeenCalledWith({ where: { clientId_pickup_production: scope } })
    const [write] = db.dtdc_accounts.updateMany.mock.calls[0]
    expect(write.where).toEqual({ id: 'live', credentials: live.credentials })
    expect(Object.keys(write.data)).toEqual(['credentials'])
    const updated = { ...live, ...write.data }
    expect(readCredentials(updated)).toEqual({ apiKey: 'existing-key', trackingToken: 'issued-live-token' })
    db.clients.findUnique.mockResolvedValue({ dtdc_accounts: [staging, updated] })
    const settings = await getSettings({ nextUrl: new URL('https://example.org/?clientId=merchant') } as NextRequest)
    const data = await settings.json()
    expect(data.dtdc_accounts[1]).toMatchObject({ production: true, hasTrackingToken: true })
    expect(data.dtdc_accounts[1]).not.toHaveProperty('credentials')
    expect(JSON.stringify(data)).not.toContain('issued-live-token')
    db.dtdc_accounts.findFirst.mockResolvedValue(updated)
    expect((await GET(request)).status).toBe(200)
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('blktracksvc.dtdc.com/'),
      expect.objectContaining({ headers: expect.objectContaining({ 'x-access-token': 'issued-live-token' }) }))
  })

  it('requires super admin access before reading the account', async () => {
    ;(authorizeSuperAdmin as jest.Mock).mockResolvedValue({ response: { status: 403 } })
    expect((await patch('token')).status).toBe(403)
    expect(db.dtdc_accounts.findUnique).not.toHaveBeenCalled()
  })

  it('rejects empty, malformed and missing-account updates without writing', async () => {
    expect((await patch(' ')).status).toBe(400)
    expect((await patch('Bearer token')).status).toBe(400)
    db.dtdc_accounts.findUnique.mockResolvedValue(null)
    expect((await patch('token')).status).toBe(404)
    expect(db.dtdc_accounts.updateMany).not.toHaveBeenCalled()
  })

  it('reports a conflict if credentials changed during the repair', async () => {
    db.dtdc_accounts.findUnique.mockResolvedValue({ ...account(true), id: 'live' })
    db.dtdc_accounts.updateMany.mockResolvedValue({ count: 0 })
    expect((await patch('new-token')).status).toBe(409)
  })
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
