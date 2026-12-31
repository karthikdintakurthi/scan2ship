import { GET, PUT } from '@/app/api/orders/[id]/route'
import { GET as listOrders, POST } from '@/app/api/orders/route'
import { prisma } from '@/lib/prisma'
import { authorizeUser } from '@/lib/auth-middleware'
import { delhiveryService } from '@/lib/delhivery'

jest.mock('next/server', () => ({
  NextResponse: class {
    headers = new Map()
    static json(data: unknown, init: { status?: number } = {}) {
      return { status: init.status ?? 200, json: async () => data, headers: new Map() }
    }
  }
}))
jest.mock('@/lib/prisma', () => ({ prisma: {
  orders: { fields: { product_details: {} }, findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn(), create: jest.fn(), update: jest.fn() },
  $transaction: (fn: (tx: unknown) => unknown) => fn(prisma),
  shipment_bookings: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
  client_credits: { updateMany: jest.fn(), update: jest.fn() },
  credit_transactions: { create: jest.fn() },
  client_order_configs: { findUnique: jest.fn() },
  user_custom_from_address: { findUnique: jest.fn() },
  user_sub_groups: { findFirst: jest.fn() },
} }))
jest.mock('@/lib/auth-middleware', () => ({
  authorizeUser: jest.fn(), UserRole: { CHILD_USER: 'child_user' },
  PermissionLevel: { READ: 'read', WRITE: 'write' }
}))
jest.mock('@/lib/security-middleware', () => ({ applySecurityMiddleware: async () => null, securityHeaders: (r: unknown) => r }))
jest.mock('@/lib/delhivery', () => {
  const service = { createOrder: jest.fn() }
  return { DelhiveryService: jest.fn(() => service), delhiveryService: service }
})
jest.mock('@/lib/analytics-service', () => ({ __esModule: true, default: { trackOrderCreation: async () => {}, trackEvent: async () => {} } }))
jest.mock('@/lib/credit-service', () => ({ CreditService: { getCreditCost: () => 1, hasSufficientCredits: async () => true, deductOrderCredits: async () => {} } }))
jest.mock('@/lib/webhook-service', () => ({ WebhookService: { triggerWebhooks: async () => {} } }))

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>
const params = { params: Promise.resolve({ id: '42' }) }
function request(body: unknown) {
  return { json: async () => body, headers: new Map([['Idempotency-Key', 'test-request']]), url: 'http://localhost/api/orders' } as never
}
const validOrder = { name: 'Test', mobile: '9876543210', address: 'Test street', city: 'Test city', state: 'Test state', country: 'India', pincode: '500001', courier_service: 'manual', pickup_location: 'test', package_value: '100', weight: '100', total_items: '1' }

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {})
  ;(authorizeUser as jest.Mock).mockResolvedValue({ user: { id: 'user-a', clientId: 'tenant-a', role: 'user', client: { id: 'tenant-a' } } })
  db.shipment_bookings.create.mockImplementation(async ({ data }) => ({ ...data, status: 'processing' }))
  db.client_credits.updateMany.mockResolvedValue({ count: 1 })
  db.client_credits.update.mockResolvedValue({ balance: 9, clients: { companyName: 'Demo' } })
  db.orders.findUnique.mockResolvedValue({ id: 42, clientId: 'tenant-a' })
  db.orders.findFirst.mockResolvedValue(null)
  db.orders.create.mockImplementation(async ({ data }) => ({ id: 42, ...data }))
  db.orders.update.mockImplementation(async ({ data }) => ({ id: 42, ...data }))
  db.client_order_configs.findUnique.mockResolvedValue(null)
  db.user_custom_from_address.findUnique.mockResolvedValue(null)
})
afterEach(() => jest.restoreAllMocks())

it.each([undefined, null, 123, {}, '', '   ', 'No Name', ' no\t NAME ', 'No-Name', 'unknown', 'N/A', '---', '12345'])(
  'rejects missing customer name %p before booking or debiting the wallet', async name => {
    const result = await POST(request({ ...validOrder, name, reseller_name: 'Shop', courier_service: 'delhivery' }))
    expect(result.status).toBe(400)
    expect((await result.json()).error).toMatch(/customer’s name/)
    expect(db.shipment_bookings.create).not.toHaveBeenCalled()
    expect(db.orders.create).not.toHaveBeenCalled()
    expect(db.client_credits.updateMany).not.toHaveBeenCalled()
    expect(delhiveryService.createOrder).not.toHaveBeenCalled()
  },
)

it('accepts and trims a single customer name with initials', async () => {
  const result = await POST(request({ ...validOrder, name: '  K. రవి  ' }))
  expect(result.status).toBe(200)
  expect(db.orders.create.mock.calls[0][0].data.name).toBe('K. రవి')
})

it.each([{ finishOnly: true }, { recoveryWaybill: '1234567890' }])('cannot start a new booking from recovery %j', async recovery => {
  const response = await POST(request({ ...validOrder, courier_service: 'delhivery', ...recovery }))
  expect(response.status).toBe(409)
  expect(db.shipment_bookings.create).not.toHaveBeenCalled()
  expect(db.client_credits.updateMany).not.toHaveBeenCalled()
  expect(delhiveryService.createOrder).not.toHaveBeenCalled()
})

it('offers a separate order only for an accessible completed submission', async () => {
  const claim = { orderId: 42, fingerprint: 'earlier-details', status: 'completed' }
  const order = { reference_number: 'REF42', tracking_id: 'AWB42', address: 'Previous address' }
  db.shipment_bookings.findUnique.mockResolvedValueOnce(claim)
  db.orders.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(order)
  const response = await POST(request({ ...validOrder, product_details: 'Changed' }))
  expect(response.status).toBe(409)
  expect((await response.json()).completedSubmission).toEqual({
    reference: 'REF42', trackingId: 'AWB42', nextKey: expect.any(String)
  })
  expect(db.orders.findFirst).toHaveBeenLastCalledWith({ where: { id: 42, clientId: 'tenant-a', created_by: 'user-a' } })
  for (const existing of [null, { ...order, delhivery_api_status: 'unconfirmed' }]) {
    db.shipment_bookings.findUnique.mockResolvedValueOnce(claim)
    db.orders.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(existing)
    const blocked = await POST(request({ ...validOrder }))
    expect(blocked.status).toBe(409)
    expect((await blocked.json()).completedSubmission).toBeUndefined()
  }
  expect(db.orders.create).not.toHaveBeenCalled()
  expect(db.client_credits.updateMany).not.toHaveBeenCalled()
  expect(delhiveryService.createOrder).not.toHaveBeenCalled()
})

it('stores optional details on order creation and rejects invalid text before creating', async () => {
  expect((await POST(request({ ...validOrder, product_details: ' SKU-1\r\nSKU-2 ' }))).status).toBe(200)
  expect(db.orders.create.mock.calls[0][0].data.product_details).toBe('SKU-1\nSKU-2')
  db.orders.create.mockClear()
  for (const product_details of [42, 'a'.repeat(2001)]) {
    expect((await POST(request({ ...validOrder, product_details }))).status).toBe(400)
  }
  expect(db.orders.create).not.toHaveBeenCalled()
})

it('blocks a carrier order before shipment creation when the storage schema is unavailable', async () => {
  db.orders.findFirst.mockRejectedValueOnce(new Error('Missing product_details column'))
  expect((await POST(request({ ...validOrder, courier_service: 'delhivery' }))).status).toBe(503)
  expect(db.orders.create).not.toHaveBeenCalled()
  expect(delhiveryService.createOrder).not.toHaveBeenCalled()
})

it('blocks a stale running Prisma client before contacting the carrier', async () => {
  const fields = prisma.orders.fields as unknown as { product_details?: unknown }
  const current = fields.product_details
  delete fields.product_details
  try {
    expect((await POST(request({ ...validOrder, courier_service: 'delhivery' }))).status).toBe(503)
    expect(delhiveryService.createOrder).not.toHaveBeenCalled()
    expect(db.orders.create).not.toHaveBeenCalled()
  } finally {
    fields.product_details = current
  }
})

it('updates and explicitly clears details, but omitted details do not overwrite saved text', async () => {
  expect((await PUT(request({ product_details: 'SKU-3\n2 units' }), params)).status).toBe(200)
  expect(db.orders.update.mock.calls[0][0]).toMatchObject({ where: { id: 42, clientId: 'tenant-a' }, data: { product_details: 'SKU-3\n2 units' } })
  await PUT(request({ product_details: '' }), params)
  expect(db.orders.update.mock.calls[1][0].data.product_details).toBeNull()
  await PUT(request({ name: 'Updated' }), params)
  expect(db.orders.update.mock.calls[2][0].data).not.toHaveProperty('product_details')
})

it('rejects invalid updates and ownership changes', async () => {
  for (const body of [{ product_details: [] }, { product_details: 'a'.repeat(2001) }, { clientId: 'tenant-b' }]) {
    expect((await PUT(request(body), params)).status).toBe(400)
  }
  expect(db.orders.update).not.toHaveBeenCalled()
})

it('scopes reads and updates to the tenant and does not update inaccessible orders', async () => {
  db.orders.findUnique.mockResolvedValue(null)
  expect((await GET(request({}), params)).status).toBe(404)
  expect((await PUT(request({ product_details: 'SKU' }), params)).status).toBe(404)
  expect(db.orders.findUnique.mock.calls.every(([args]) => args.where.clientId === 'tenant-a')).toBe(true)
  expect(db.orders.update).not.toHaveBeenCalled()
})

it('keeps child-user access consistent with the order list', async () => {
  ;(authorizeUser as jest.Mock).mockResolvedValue({ user: { id: 'child-a', clientId: 'tenant-a', role: 'child_user', client: { id: 'tenant-a' } } })
  db.user_sub_groups.findFirst.mockResolvedValue({ subGroups: { name: 'Team A' } })
  await PUT(request({ product_details: 'SKU' }), params)
  expect(db.orders.update.mock.calls[0][0].where).toMatchObject({ clientId: 'tenant-a', OR: [{ sub_group: 'Team A' }, { created_by: 'child-a' }] })
})

it('keeps saved line items and manual details readable without a product service', async () => {
  const items = [{ name: 'Sample', sku: 'ABC', quantity: 2 }]
  db.orders.findMany.mockResolvedValue([
    { id: 1, products: JSON.stringify(items) },
    { id: 2, products: items },
    { id: 3, products: 'bad JSON', product_details: 'Manual notes' }
  ])
  db.orders.count.mockResolvedValue(3)
  const response = await listOrders(request({}))
  expect(response.status).toBe(200)
  expect((await response.json()).orders).toEqual([
    { id: 1, products: items },
    { id: 2, products: items },
    { id: 3, products: null, product_details: 'Manual notes' }
  ])
})
