// Use an empty local database with the tracking migration installed. No provider traffic.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import jwt from 'jsonwebtoken'
import { NextRequest } from 'next/server'

async function run() {
  const db = new URL(process.env.FAST2SMS_TEST_DATABASE_URL || 'about:blank')
  assert(db.protocol === 'postgresql:' && ['127.0.0.1', 'localhost'].includes(db.hostname))
  assert(/^\/scan2ship_booking_[a-z0-9]+$/.test(db.pathname))
  for (const [k, v] of db.searchParams) assert(k === 'host' && v.startsWith('/private/tmp/wa-test.'))
  Object.assign(process.env, {
    DATABASE_URL: db.toString(),
    NODE_ENV: 'test',
    VERCEL_ENV: 'production',
    JWT_SECRET: randomUUID(),
    ENCRYPTION_KEY: randomUUID(),
    CRON_SECRET: randomUUID(),
    WA_ENABLED: 'false',
  })
  let reply: 'ok' | 'timeout' | 'reject' | 'limit' = 'ok'
  const calls: { url: string; options?: RequestInit }[] = []
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), options })
    if (reply === 'timeout') throw Error('simulated timeout')
    if (reply === 'limit') return Response.json({ return: false }, { status: 429 })
    if (reply === 'reject') return Response.json({ return: false, errors_keys: ['wallet'] }, { status: 400 })
    return Response.json({ return: true, request_id: 'Wa' + calls.length })
  }
  const { prisma } = await import('../src/lib/prisma')
  const api = await import('../src/app/api/admin/fast2sms/route')
  const cron = await import('../src/app/api/cron/fast2sms/route')
  const { submitOrder } = await import('../src/lib/shipment-booking')
  const url = 'https://local.test/api/admin/fast2sms'
  const clientId = randomUUID(),
    other = randomUUID(),
    user = randomUUID(),
    master = randomUUID()
  const admin = (body?: object, actor: string = master, query = '') =>
    api[body ? 'POST' : 'GET'](
      new NextRequest(url + query, {
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
        headers: { Authorization: 'Bearer ' + jwt.sign({ userId: actor }, process.env.JWT_SECRET!) },
      }),
    )
  const work = async (secret = process.env.CRON_SECRET) => {
    const response = await cron.GET(
      new Request('https://local.test/api/cron/fast2sms', {
        headers: { authorization: 'Bearer ' + secret },
      }),
    )
    assert.equal(response.status, secret === process.env.CRON_SECRET ? 204 : 401)
  }
  const jobs = prisma.fast2sms_notifications
  const settings = prisma.fast2sms_settings
  const state = async (orderId: number) => jobs.findUniqueOrThrow({ where: { orderId } })
  const base = {
    clientId,
    name: 'Test',
    mobile: '+91 9000000001',
    reseller_mobile: '9000000002',
    courier_service: 'manual',
    country: 'India',
    city: 'Delhi',
    state: 'Delhi',
    address: 'Test',
    pickup_location: 'test',
    pincode: '110001',
    total_items: 1,
    weight: 100,
    package_value: 10,
    updated_at: new Date(),
  }
  const order = (tracking_id: string | null, fields = {}) =>
    prisma.orders.create({ data: { ...base, tracking_id, ...fields } })
  try {
    assert.equal(await settings.count(), 0)
    assert.equal(await jobs.count(), 0)
    const codes = new Map<string, number>()
    for (const id of [clientId, other]) {
      const client = await prisma.clients.create({
        data: {
          id,
          email: id + '@example.test',
          name: 'Shop',
          companyName: id === clientId ? 'First Shop' : 'Second Shop',
          updatedAt: new Date(),
          courier_services: {
            create: { id: randomUUID(), code: 'manual', name: id === clientId ? 'Express' : 'Speed' },
          },
          client_credits: { create: { id: randomUUID(), balance: 50, updatedAt: new Date() } },
        },
      })
      codes.set(id, client.trackingCode)
    }
    for (const [role, id] of [
      ['master_admin', master],
      ['client_admin', user],
      ['super_admin', randomUUID()],
    ]) {
      await prisma.users.create({
        data: { id, clientId, email: id + '@example.test', name: role, role, updatedAt: new Date() },
      })
      if (role !== 'master_admin') {
        assert.equal((await admin(undefined, id)).status, 403)
        assert.equal((await admin({ action: 'saveKey', apiKey: 'bad-key-value' }, id)).status, 403)
      }
    }
    assert.equal((await api.GET(new NextRequest(url))).status, 401)
    assert.equal((await admin({ action: 'enable', confirmed: true })).status, 400)
    const secret = randomUUID()
    const save = async (apiKey: string) => {
      const result = await admin({ action: 'saveKey', apiKey, enabled: true })
      assert.equal(result.status, 200)
      const data = await result.json()
      assert(!JSON.stringify(data).includes(apiKey))
      assert(data.configured)
      const config = await settings.findFirstOrThrow()
      assert(config.credential && !config.credential.includes(apiKey))
      assert(!JSON.stringify(await (await admin()).json()).includes(config.credential))
    }
    await save(randomUUID())
    await save(secret)
    const old = await order('OLD')
    assert.equal((await admin({ action: 'enable' })).status, 400)
    assert.equal(await jobs.count(), 0)
    const enable = async () => assert.equal((await admin({ action: 'enable', confirmed: true })).status, 200)
    await enable()
    await prisma.orders.update({ where: { id: old.id }, data: { tracking_id: 'OLD' } })
    await assert.rejects(
      prisma.$transaction(async (tx) => {
        await tx.orders.create({ data: { ...base, tracking_id: 'ROLLBACK' } })
        throw Error('rollback')
      }),
      /rollback/,
    )
    const late = await order(null, { clientId: other })
    await prisma.orders.update({ where: { id: late.id }, data: { tracking_id: 'Pending' } })
    assert.equal(await jobs.count(), 0)
    console.log(
      'PASS master-only access, key rotation, no backfill, disabled, untracked and rolled-back orders',
    )
    const submission = randomUUID()
    const submit = () =>
      submitOrder(
        { id: user, clientId } as Parameters<typeof submitOrder>[0],
        { ...base, created_by: user, tracking_id: 'AWB001', reseller_name: '  Seller | Shop  ' },
        submission,
        1,
        { skipTracking: false },
      )
    const first = (await submit()).order
    assert((await submit()).replay)
    await prisma.orders.update({ where: { id: late.id }, data: { tracking_id: 'AWB002' } })
    await prisma.orders.update({
      where: { id: first.id },
      data: { tracking_status: 'manifested', tracking_id: 'AWB001' },
    })
    assert.equal(await jobs.count(), 2)
    await work('wrong')
    process.env.VERCEL_ENV = 'preview'
    await work()
    assert.equal(calls.length, 0)
    process.env.VERCEL_ENV = 'production'
    await Promise.all([work(), work()])
    assert.equal(calls.length, 2)
    for (const { url, options } of calls) {
      assert.equal(url, 'https://www.fast2sms.com/dev/whatsapp')
      assert.equal(options?.method, 'POST')
      assert.equal(new Headers(options?.headers).get('authorization'), secret)
      const body = JSON.parse(String(options?.body))
      assert.equal(body.message_id, '57381')
      assert.equal(body.numbers, '9000000001')
    }
    assert.deepEqual(calls.map((call) => JSON.parse(String(call.options?.body)).variables_values).sort(), [
      'Second Shop|Speed|AWB002|https://app.scan2ship.in/tracking/' + codes.get(other) + '?awb=AWB002',
      'Seller Shop|Express|AWB001|https://app.scan2ship.in/tracking/' + codes.get(clientId) + '?awb=AWB001',
    ])
    assert.equal((await state(first.id)).state, 'accepted')
    assert((await state(late.id)).requestId)
    await prisma.orders.update({ where: { id: late.id }, data: { tracking_id: null } })
    await prisma.orders.update({ where: { id: late.id }, data: { tracking_id: 'AWB002' } })
    await work()
    assert.equal(calls.length, 2)
    console.log(
      'PASS assignment at creation and later, four fields, tenant-specific names, auth, preview and concurrency',
    )
    const paused = await order('PAUSE')
    await admin({ action: 'disable' })
    await order('DISABLED')
    await enable()
    const cancelled = await order('CANCEL', { tracking_status: 'cancelled' })
    const invalid = await order('BAD', { mobile: '123' })
    const deleted = await order('DELETE')
    await prisma.orders.delete({ where: { id: deleted.id } })
    const test = await order('TEST', { courier_service: 'dtdc_api' })
    await work()
    for (const row of [paused, cancelled, invalid, deleted, test])
      assert.equal((await state(row.id)).state, 'skipped')
    assert.equal(calls.length, 2)
    console.log('PASS pause and resume, invalid customer, deleted, cancelled and unverified DTDC shipments')
    reply = 'timeout'
    const uncertain = await order('TIMEOUT')
    await work()
    await work()
    assert.equal(calls.length, 3)
    assert.equal((await state(uncertain.id)).state, 'unknown')
    reply = 'reject'
    const declined = await order('REJECT')
    await work()
    assert.equal((await state(declined.id)).reason, 'wallet')
    reply = 'limit'
    const throttled = await order('LIMIT')
    await work()
    assert.equal((await state(throttled.id)).state, 'queued')
    await jobs.update({ where: { orderId: throttled.id }, data: { dueAt: new Date(0) } })
    reply = 'ok'
    await work()
    assert.equal((await state(throttled.id)).attempts, 2)
    assert.equal((await state(throttled.id)).state, 'accepted')
    assert.equal((await admin({ action: 'removeKey' })).status, 200)
    assert.equal((await settings.findFirstOrThrow()).credential, null)
    assert.equal((await settings.findFirstOrThrow()).enabled, false)
    const history = '?view=alerts'
    assert.equal((await admin(undefined, user, history)).status, 403)
    assert.equal((await admin(undefined, master, history + '&after=invalid')).status, 400)
    const createdAt = new Date(Date.now() + 10000)
    await jobs.createMany({
      data: Array.from({ length: 26 }, (_, i) => ({
        orderId: 1000 + i,
        clientId,
        generation: 'local',
        createdAt,
        state: 'accepted',
      })),
    })
    assert.deepEqual((await (await admin()).json()).recent, [])
    const page = await (await admin(undefined, master, history)).json()
    assert.equal(page.alerts.length, 25)
    assert.equal(page.next, 1001)
    assert.deepEqual(Object.keys(page.alerts[0]).sort(), [
      'clientId',
      'createdAt',
      'orderId',
      'reason',
      'requestId',
      'state',
    ])
    await jobs.create({ data: { orderId: 2000, clientId, generation: 'local', createdAt } })
    const older = await (await admin(undefined, master, history + '&after=' + page.next)).json()
    assert.equal(older.alerts[0].orderId, 1000)
    assert.equal(older.next, null)
    assert.deepEqual(page.clients, [
      { id: clientId, companyName: 'First Shop' },
      { id: other, companyName: 'Second Shop' },
    ])
    assert.equal(older.clients, undefined)
    const search = async (query: string) => {
      const result = await admin(undefined, master, history + '&' + query)
      assert.equal(result.status, 200)
      return result.json()
    }
    for (const invalid of [
      'orderId=abc',
      'orderId=2147483648',
      'orderId=0',
      'status=invalid',
      'from=2026-02-29',
      'to=invalid',
      'from=2026-12-26&to=2026-12-25',
    ]) {
      assert.equal((await admin(undefined, master, history + '&' + invalid)).status, 400)
    }
    const filters = 'clientId=' + clientId + '&status=accepted'
    const filtered = await search(filters)
    assert.equal(filtered.alerts.length, 25)
    assert.equal(filtered.next, 1001)
    assert.equal(filtered.alerts[0].orderId, 1025)
    const more = await search(filters + '&after=' + filtered.next)
    assert.equal(more.alerts[0].orderId, 1000)
    assert(
      more.alerts.every(
        (r: { clientId: string; state: string }) => r.clientId === clientId && r.state === 'accepted',
      ),
    )
    const atMidnight = '2024-05-05T18:30:00.000Z'
    await jobs.createMany({
      data: [
        '2024-05-05T18:29:59.999Z',
        atMidnight,
        '2024-05-06T18:29:59.999Z',
        '2024-05-06T18:30:00.000Z',
      ].map((time, i) => ({
        orderId: 3000 + i,
        clientId: other,
        state: 'skipped',
        generation: 'local',
        createdAt: new Date(time),
      })),
    })
    const day = 'from=2024-05-06&to=2024-05-06'
    const ids = async (query: string) =>
      (await search(query)).alerts.map((r: { orderId: number }) => r.orderId)
    assert.deepEqual(await ids(day), [3002, 3001])
    assert.deepEqual(await ids('to=2024-05-05'), [3000])
    assert.deepEqual(await ids('from=2024-05-07&orderId=3003'), [3003])
    assert.deepEqual(await ids(day + '&orderId=%233001&clientId=' + other + '&status=skipped'), [3001])
    assert.deepEqual(await ids(day + '&orderId=3001&clientId=' + clientId), [])
    assert.deepEqual(await ids(day + '&status=accepted'), [])
    console.log('PASS exact order ID, client, state, IST bounds, validation and filtered pagination')
    console.log('PASS bounded master-only alert history with new arrivals and tied timestamps')
    console.log('PASS no duplicate on timeout, rejection, throttling recovery and key removal')
  } finally {
    await prisma.$disconnect()
  }
}
run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
