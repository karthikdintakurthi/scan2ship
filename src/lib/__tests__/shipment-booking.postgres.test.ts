/** @jest-environment-options {"customExportConditions":["node","node-addons"]} */
import { randomUUID } from 'node:crypto'
import type { NextRequest } from 'next/server'
import type { AuthenticatedUser } from '@/lib/auth-middleware'
import { prisma } from '@/lib/prisma'
import { sealCredentials } from '@/lib/dtdc/credentials'
import { submitOrder } from '@/lib/shipment-booking'
import { BookingError } from '@/lib/booking-error'
import { fulfillOrder } from '@/app/api/orders/fulfill-order'
import { authorizeUser } from '@/lib/auth-middleware'

import { setImmediate } from 'node:timers'
jest.unmock('path')
jest.unmock('fs/promises')

// Opt in only on a disposable local database with the current migrations applied.
jest.mock('@/lib/prisma', () => {
  const url = process.env.BOOKING_TEST_DATABASE_URL
  if (!url) return { prisma: null }
  const db = new URL(url)
  if (!['localhost', '127.0.0.1'].includes(db.hostname) || !/^\/scan2ship_booking_[a-z0-9]+$/.test(db.pathname) ||
      db.searchParams.getAll('host').some((h: string) => !h.startsWith('/'))) throw new Error('Use a disposable local booking database')
  const { PrismaClient } = jest.requireActual('@prisma/client')
  return { prisma: new PrismaClient({ datasourceUrl: url }) }
})
jest.mock('next/server', () => ({ NextResponse: class {
  static json(data: unknown, init: { status?: number } = {}) { return { status: init.status ?? 200, json: async () => data } }
} }))
jest.mock('@/lib/auth-middleware', () => ({
  authorizeUser: jest.fn(), UserRole: { CHILD_USER: 'child_user' }, PermissionLevel: { WRITE: 'write' }
}))
jest.mock('@/lib/security-middleware', () => ({ applySecurityMiddleware: async () => null }))
jest.mock('@/lib/webhook-service', () => ({ WebhookService: { triggerWebhooks: jest.fn() } }))
jest.mock('@/lib/pickup-location-config', () => ({ getDelhiveryApiKey: async () => 'fake-key' }))

const suite = process.env.BOOKING_TEST_DATABASE_URL ? describe : describe.skip
suite('Concurrent shipment requests on PostgreSQL', () => {
  const clientId = randomUUID()
  const user = { id: randomUUID(), role: 'user', clientId } as AuthenticatedUser
  const base = {
    clientId, created_by: user.id, reference_number: 'TEST-123', name: 'Test', mobile: '9000000001',
    address: 'Main road', city: 'Salem', state: 'Tamil Nadu', pincode: '636010', country: 'India',
    package_value: 500, weight: 250, total_items: 3, courier_service: 'delhivery', pickup_location: 'warehouse',
    is_cod: false, updated_at: new Date()
  }
  const send = (key: string, courier = 'delhivery', tracking_id?: string) =>
    submitOrder(user, { ...base, tracking_id, courier_service: courier }, key, 1, { skipTracking: false })
  const respond = (awb: string) => ({ ok: true, json: async () => ({ success: true, packages: [{ waybill: awb }] }) }) as Response
  const count = () => prisma.credit_transactions.count({ where: { clientId } })
  const balance = async () => (await prisma.client_credits.findUniqueOrThrow({ where: { clientId } })).balance
  const carrier = jest.mocked(fetch)
  beforeAll(async () => {
    Object.assign(globalThis, { setImmediate })
    expect(jest.isMockFunction(fetch)).toBe(true)
    const scope = { clientId, pickup: 'warehouse', production: false }
    await prisma.clients.create({ data: {
      id: clientId, name: 'Test', companyName: 'Test', email: clientId + '@example.test', updatedAt: new Date(),
      users: { create: { id: user.id, email: user.id + '@example.test', name: 'Test', updatedAt: new Date() } },
      client_credits: { create: { id: randomUUID(), balance: 40, updatedAt: new Date() } },
      pickup_locations: { create: { id: randomUUID(), label: 'Warehouse', value: scope.pickup } },
      courier_services: { create: { id: randomUUID(), code: 'dtdc_api', name: 'DTDC' } },
      dtdc_accounts: { create: {
        pickup: scope.pickup, enabled: true, production: false, customerCode: 'TEST', serviceType: 'Test',
        commodity: 'Books', riskSurcharge: false, senderName: 'Store', phone: '9000000000', address: 'Warehouse',
        city: 'Delhi', state: 'Delhi', pincode: '110001', credentials: sealCredentials(scope, { apiKey: 'fake', trackingToken: 'fake' })
      } }
    } })
  })
  beforeEach(() => {
    carrier.mockReset()
    ;(authorizeUser as jest.Mock).mockResolvedValue({ user })
  })
  afterAll(async () => { await prisma.$disconnect() })

  it.each(['manual', 'india_post', 'dtdc', 'dtdc_plus', 'dtdc_cod', 'other', 'delhivery', 'dtdc_api'])(
    'creates and charges only once for concurrent %s requests', async courier => {
      const key = randomUUID()
      const before = await count()
      const initial = await balance()
      carrier.mockImplementation(async (_url, init) => {
        if (courier !== 'dtdc_api') return respond('DLV123')
        const shipment = JSON.parse(String(init?.body)).consignments[0]
        return { ok: true, status: 200, json: async () => ({ status: 'OK', data: [
          { success: true, reference_number: 'D123', customer_reference_number: shipment.customer_reference_number }
        ] }) } as Response
      })
      const results = await Promise.allSettled(Array.from({ length: 5 }, () => send(key, courier)))
      const created = results.filter(r => r.status === 'fulfilled' && !r.value.replay)
      expect(created).toHaveLength(1)
      for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ status: 409 })
      const repeat = await send(key, courier)
      expect(repeat.replay).toBe(true)
      expect(await count()).toBe(before + 1)
      expect(await balance()).toBe(initial - 1)
      expect(carrier).toHaveBeenCalledTimes(['delhivery', 'dtdc_api'].includes(courier) ? 1 : 0)
      if (courier === 'dtdc_api') {
        expect(await prisma.dtdc_bookings.findUnique({ where: { orderId: repeat.order.id } })).toMatchObject({ awb: 'D123' })
      }
      await expect(send(key, 'changed')).rejects.toMatchObject({
        status: 409, completedSubmission: { reference: base.reference_number, trackingId: repeat.order.tracking_id }
      })
    })
  it('uses one claim for repeated confirmations of a separate shipment', async () => {
    const key = randomUUID()
    const initial = await balance()
    carrier.mockResolvedValueOnce(respond('FIRST')).mockResolvedValueOnce(respond('SECOND'))
    await send(key)
    const changed = (submission: string) => submitOrder(user, { ...base, address: 'New street' },
      submission, 1, { skipTracking: false })
    const conflict = async () => {
      try { await changed(key) } catch (error) {
        if (error instanceof BookingError && error.completedSubmission) return error.completedSubmission.nextKey
        throw error
      }
      throw new Error('Expected a completed submission conflict')
    }
    const nextKeys = await Promise.all([conflict(), conflict()])
    expect(nextKeys[0]).toBe(nextKeys[1])
    expect(nextKeys[0]).not.toBe(key)
    expect(carrier).toHaveBeenCalledTimes(1)
    expect(await balance()).toBe(initial - 1)
    await Promise.allSettled(nextKeys.map(changed))
    expect(await changed(nextKeys[0])).toMatchObject({ replay: true, order: { tracking_id: 'SECOND' } })
    expect(carrier).toHaveBeenCalledTimes(2)
    expect(await balance()).toBe(initial - 2)
  })
  it('prevents two distinct submissions using the same manual DTDC slip', async () => {
    const results = await Promise.allSettled([send(randomUUID(), 'dtdc', 'A123'), send(randomUUID(), 'dtdc_cod', 'a123')])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(carrier).not.toHaveBeenCalled()
  })
  it('does not resend on a timeout or charge for an unknown result', async () => {
    const initial = await balance()
    carrier.mockRejectedValue(new Error('timeout'))
    const key = randomUUID()
    for (let i = 0; i < 2; i++) await expect(send(key)).rejects.toMatchObject({ status: 409 })
    await expect(send(key, 'manual')).rejects.toMatchObject({ status: 409, completedSubmission: undefined })
    expect(carrier).toHaveBeenCalledTimes(1)
    expect(await balance()).toBe(initial)
  })
  it('verifies a timed-out Delhivery booking without a second shipment and settles it only once', async () => {
    const key = randomUUID()
    const initial = await balance()
    const before = await count()
    const awb = '123456789101'
    const verify = (submission = key, input = base) => submitOrder(user, input, submission, 1,
      { skipTracking: false, finishOnly: true, recoveryWaybill: awb })
    carrier.mockRejectedValueOnce(new Error('timeout'))
    await expect(send(key)).rejects.toMatchObject({ status: 409, recovery: { action: 'verify-delhivery' } })
    await expect(verify(randomUUID())).rejects.toMatchObject({ status: 409 })
    await expect(verify(key, { ...base, weight: 900 })).rejects.toMatchObject({ status: 409 })
    expect(carrier).toHaveBeenCalledTimes(1)
    const Shipment = {
      ReferenceNo: base.reference_number, AWB: awb, Status: { Status: 'Manifested' },
      Consignee: { Name: base.name, PinCode: Number(base.pincode) }
    }
    const tracking = (ShipmentData: unknown[]) => ({ ok: true, json: async () => ({ ShipmentData }) }) as Response
    for (const data of [[], [{ Shipment }, { Shipment }], [{ Shipment: { ...Shipment, ReferenceNo: 'wrong' } }],
      [{ Shipment: { ...Shipment, AWB: 'wrong' } }], [{ Shipment: { ...Shipment, Status: { Status: 'Cancelled' } } }],
      [{ Shipment: { ...Shipment, Consignee: { Name: 'Different customer', PinCode: 636010 } } }]]) {
      carrier.mockResolvedValueOnce(tracking(data))
      await expect(verify()).rejects.toMatchObject({ status: 409 })
    }
    expect(await balance()).toBe(initial)
    expect(await count()).toBe(before)
    carrier.mockResolvedValue(tracking([{ Shipment }]))
    await prisma.client_credits.update({ where: { clientId }, data: { balance: 0 } })
    await expect(verify()).rejects.toMatchObject({ status: 402 })
    expect(await count()).toBe(before)
    await prisma.client_credits.update({ where: { clientId }, data: { balance: initial } })
    await Promise.allSettled([verify(), verify()])
    expect(await verify()).toMatchObject({ replay: true, order: { tracking_id: awb } })
    expect(await count()).toBe(before + 1)
    expect(await balance()).toBe(initial - 1)
    expect(carrier.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
    for (const [url, init] of carrier.mock.calls.slice(1)) {
      expect(new URL(String(url)).searchParams.get('ref_ids')).toBe(base.reference_number)
      expect(init?.method ?? 'GET').toBe('GET')
    }
  })
  it('allows correction only after a clear rejection', async () => {
    const key = randomUUID()
    const initial = await balance()
    carrier.mockResolvedValueOnce({ ok: true, json: async () => ({ success: false, packages: [{ status: 'Fail' }] }) } as Response)
    await expect(send(key)).rejects.toMatchObject({ status: 422 })
    expect(await balance()).toBe(initial)
    carrier.mockResolvedValueOnce(respond('DLV789'))
    expect((await submitOrder(user, { ...base, weight: 300 }, key, 1, { skipTracking: false })).order.tracking_id).toBe('DLV789')
    expect(await balance()).toBe(initial - 1)
  })
  it('uses one courier request across delayed fulfillment and retry without a second charge', async () => {
    const { order } = await submitOrder(user, base, randomUUID(), 1, { skipTracking: true })
    const initial = await balance()
    carrier.mockResolvedValue(respond('DLV999'))
    const run = (retry: boolean) => fulfillOrder({} as NextRequest, { params: Promise.resolve({ id: String(order.id) }) }, retry)
    const replies = await Promise.all([run(false), run(true), run(false)])
    expect(replies.some(r => r.status === 200)).toBe(true)
    expect(await (await run(true)).json()).toMatchObject({ alreadyFulfilled: true, trackingId: 'DLV999' })
    expect(carrier).toHaveBeenCalledTimes(1)
    expect(await balance()).toBe(initial)
  })

  it('recovers a saved carrier result after settlement failed, without resending', async () => {
    const key = randomUUID()
    const operator = { ...user, id: randomUUID() }
    const before = await count()
    const initial = await balance()
    carrier.mockResolvedValue(respond('RECOVERY'))
    // Simulate a failed order insert via the creator foreign key, then repair it.
    const run = () => submitOrder(operator, { ...base, created_by: operator.id }, key, 1, { skipTracking: false })
    await expect(run()).rejects.toMatchObject({ status: 500 })
    await expect(submitOrder(operator, { ...base, created_by: operator.id, weight: 500 }, key, 1, { skipTracking: false }))
      .rejects.toMatchObject({ status: 409, completedSubmission: undefined, message: expect.stringContaining('RECOVERY') })
    expect(await count()).toBe(before)
    await prisma.users.create({ data: {
      clientId, id: operator.id, name: 'Test', email: operator.id + '@example.test', updatedAt: new Date()
    } })
    expect((await run()).order.tracking_id).toBe('RECOVERY')
    expect(carrier).toHaveBeenCalledTimes(1)
    expect(await balance()).toBe(initial - 1)
    expect(await count()).toBe(before + 1)
  })

  it('permits only one booking with the last credit and allows a replay at zero balance', async () => {
    await prisma.client_credits.update({ where: { clientId }, data: { balance: 1 } })
    carrier.mockResolvedValue(respond('FINAL'))
    const keys = [randomUUID(), randomUUID()]
    const results = await Promise.allSettled(keys.map(key => send(key)))
    const winner = results.findIndex(r => r.status === 'fulfilled')
    expect(winner).toBeGreaterThanOrEqual(0)
    expect(results[1 - winner]).toMatchObject({ status: 'rejected', reason: { status: 402 } })
    expect((await send(keys[winner])).replay).toBe(true)
    expect(await balance()).toBe(0)
    expect(carrier).toHaveBeenCalledTimes(1)
  })
})
