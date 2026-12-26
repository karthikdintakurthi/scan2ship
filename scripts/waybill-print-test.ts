// Run with tsx against a migrated, disposable local database. No courier calls.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import jwt from 'jsonwebtoken'
import { NextRequest } from 'next/server'

async function run() {
  const db = new URL(process.env.PRINT_TEST_DATABASE_URL || 'about:blank')
  assert(db.protocol === 'postgresql:' && ['127.0.0.1', 'localhost'].includes(db.hostname))
  assert(db.pathname === '/scan2ship_print')
  for (const [k, v] of db.searchParams) assert(k === 'host' && v.startsWith('/private/tmp/s2s-print.'))
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: db.toString(),
    JWT_SECRET: randomUUID(),
    ENCRYPTION_KEY: randomUUID(),
    WA_ENABLED: 'false',
  })
  const { prisma } = await import('../src/lib/prisma')
  const api = await import('../src/app/api/orders/waybill-prints/route')
  const list = await import('../src/app/api/orders/route')
  const labels = await import('../src/app/api/orders/[id]/waybill/route')
  const clientId = randomUUID(),
    other = randomUUID(),
    staff = randomUUID(),
    child = randomUUID()
  const request = (url: string, userId: string = staff, body?: object) =>
    new NextRequest('http://localhost/api/orders' + url, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + jwt.sign({ userId }, process.env.JWT_SECRET!) },
      body: body ? JSON.stringify(body) : undefined,
    })
  const print = (
    ids: number[],
    revision = 0,
    batchId = randomUUID(),
    user: string = staff,
    format = 'thermal',
  ) =>
    api.POST(
      request('/waybill-prints', user, {
        labels: ids.map((id) => ({ id, revision })),
        batchId,
        format,
        userName: 'Untrusted',
      }),
    )
  const history = async (id: number) => {
    const res = await api.GET(request('/waybill-prints?history=true&ids=' + id))
    assert.equal(res.status, 200)
    return (await res.json())[0]
  }
  const filtered = async (status: string) => {
    const res = await list.GET(request('?limit=1&printStatus=' + status))
    assert.equal(res.status, 200)
    return res.json()
  }
  try {
    for (const id of [clientId, other]) {
      await prisma.clients.create({
        data: {
          id,
          email: id + '@example.test',
          name: 'Shop',
          companyName: 'Shop',
          updatedAt: new Date(),
        },
      })
    }
    for (const [id, role] of [
      [staff, 'client_admin'],
      [child, 'child_user'],
    ]) {
      await prisma.users.create({
        data: {
          id,
          role,
          name: 'Staff',
          email: id + '@example.test',
          clientId,
          updatedAt: new Date(),
        },
      })
    }
    const create = (owner: string) =>
      prisma.orders.create({
        data: {
          clientId: owner,
          name: 'Test',
          mobile: '9000000001',
          country: 'India',
          city: 'Delhi',
          state: 'Delhi',
          address: 'Test',
          pincode: '110001',
          courier_service: 'manual',
          pickup_location: 'Shop',
          weight: 100,
          total_items: 1,
          package_value: 80,
          product_details: 'Pack A',
          updated_at: new Date(),
        },
      })
    const { id } = await create(clientId)
    const second = await create(clientId)
    const foreign = await create(other)
    for (const format of ['standard', 'a5', 'thermal', 'r4']) {
      const res = await labels.GET(request('/' + id + '/waybill?' + format + '=true'), {
        params: Promise.resolve({ id: String(id) }),
      })
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('X-Waybill-Revision'), '0')
      assert.equal(res.headers.get('X-Waybill-Print-Count'), '0')
      assert.match(await res.text(), /Pack A/)
    }
    assert.equal((await print([id, id])).status, 400)
    assert.equal((await print([id], 0, randomUUID(), staff, 'bad')).status, 400)
    assert.equal((await print([id, foreign.id])).status, 404)
    assert.equal((await print([id], 0, randomUUID(), child)).status, 404)
    assert.equal((await api.GET(request('/waybill-prints?ids=' + foreign.id))).status, 404)
    assert.equal(
      (await api.GET(new NextRequest('http://localhost/api/orders/waybill-prints?ids=' + id))).status,
      401,
    )
    assert.equal((await filtered('unprinted')).pagination.totalCount, 2)
    assert.equal((await history(id)).waybillPrints.length, 0)
    const batch = randomUUID()
    for (let attempt = 0; attempt < 2; attempt++)
      assert.equal((await print([id, second.id], 0, batch)).status, 200)
    assert.equal((await history(id)).waybillPrintCount, 1)
    assert.equal((await filtered('printed')).pagination.totalCount, 2)
    const edit = (data: object) => prisma.orders.update({ where: { id }, data })
    await edit({ tracking_status: 'delivered', updated_at: new Date(), product_details: 'Pack A' })
    assert.equal((await history(id)).waybillPrintCount, 1)
    assert.equal((await print([id])).status, 200)
    const printed = await history(id)
    assert.equal(printed.waybillPrintCount, 2)
    assert.equal(printed.waybillPrints.length, 2)
    assert.equal(printed.waybillPrints[0].userName, 'Staff')
    assert.equal(printed.waybillPrints[0].userId, undefined)
    await edit({ tracking_id: 'AWB-1' })
    assert.deepEqual(await (await print([id, second.id])).json(), { confirmed: [second.id], changed: [id] })
    const updated = await filtered('updated')
    assert.equal(updated.pagination.totalCount, 1)
    assert.equal(updated.orders[0].waybillPrintCount, 0)
    assert.equal(updated.orders[0].waybillPrints.length, 1)
    assert.equal((await filtered('unprinted')).pagination.totalCount, 1)
    assert.equal((await print([id], 1)).status, 200)
    assert.equal((await history(id)).waybillPrintCount, 1)
    assert.equal((await history(id)).waybillPrints.length, 3)
    await edit({ address: 'New address' })
    await edit({ product_details: 'Pack B' })
    assert.equal((await history(id)).waybillRevision, 3)
    assert.equal((await history(id)).waybillPrintCount, 0)
    await prisma.orders.delete({ where: { id } })
    assert.equal(await prisma.waybill_prints.count({ where: { orderId: id } }), 0)
    console.log('PASS waybill formats, scoped history, batch retries, filters, label edits and deletion')
  } finally {
    await prisma.clients.deleteMany({ where: { id: { in: [clientId, other] } } })
    await prisma.$disconnect()
  }
}
run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
