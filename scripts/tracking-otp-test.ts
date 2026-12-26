// Local integration checks. Use a fresh database. No real provider requests.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'

async function run() {
  const db = new URL(process.env.TRACKING_OTP_TEST_DATABASE_URL || 'about:blank')
  assert(db.protocol === 'postgresql:' && ['127.0.0.1', 'localhost'].includes(db.hostname))
  assert(/^\/scan2ship_booking_[a-z0-9]+$/.test(db.pathname))
  for (const [k, v] of db.searchParams) assert(k === 'host' && v.startsWith('/private/tmp/wa-test.'))
  Object.assign(process.env, {
    DATABASE_URL: db.toString(),
    NODE_ENV: 'test',
    ENCRYPTION_KEY: randomUUID(),
    TRACKING_OTP_SECRET: randomUUID(),
    TRACKING_OTP_MESSAGE_ID: '12345',
    WA_ENABLED: 'false',
  })
  delete process.env.TRACKING_OTP_ENABLED
  const apiKey = randomUUID()
  const sends: { numbers: string; variables_values: string }[] = []
  let provider = 'accepted'
  global.fetch = async (url, init) => {
    assert.equal(String(url), 'https://www.fast2sms.com/dev/whatsapp')
    assert.equal(init?.method, 'POST')
    assert.equal(new Headers(init?.headers).get('authorization'), apiKey)
    const message = JSON.parse(String(init?.body))
    assert.deepEqual(Object.keys(message).sort(), ['message_id', 'numbers', 'variables_values'])
    assert.equal(message.message_id, '12345')
    assert.match(message.variables_values, /^\d{6}$/)
    sends.push(message)
    if (provider === 'timeout') throw Error('network')
    if (provider === 'reject') return Response.json({ return: false, echo: message }, { status: 400 })
    return Response.json({ return: true, request_id: randomUUID() })
  }
  const { prisma } = await import('../src/lib/prisma')
  const { sealKey } = await import('../src/lib/fast2sms/credentials')
  const { POST: track } = await import('../src/app/api/tracking/route')
  const { POST: otp } = await import('../src/app/api/tracking/otp/route')
  const mobile = '9000000001',
    reseller = '9000000002'
  function post(body: object, cookie = '', path = '', headers: Record<string, string> = {}) {
    return new NextRequest('https://example.test/api/tracking' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '192.0.2.1', cookie, ...headers },
      body: JSON.stringify(body),
    })
  }
  const send = (number = mobile, headers = {}) =>
    otp(post({ action: 'send', mobile: number }, '', '/otp', headers))
  const verify = (challenge: string, code: string, number = mobile) =>
    otp(post({ action: 'verify', mobile: number, challenge, code }, '', '/otp'))
  const lookup = (number = mobile, cookie = '', params: object = { view: 'orders' }) =>
    track(post({ mobile: number, ...params }, cookie))
  const expireCooldown = () =>
    prisma.rate_limits.updateMany({
      where: { key: { startsWith: 'tracking-otp:resend:' } },
      data: { expiresAt: new Date(0) },
    })
  try {
    assert.equal(await prisma.fast2sms_settings.count(), 0)
    assert.equal(await prisma.orders.count(), 0)
    const clientId = randomUUID()
    await prisma.clients.create({
      data: {
        id: clientId,
        name: 'Test',
        companyName: 'Test Shop',
        email: clientId + '@example.test',
        updatedAt: new Date(),
      },
    })
    await prisma.orders.create({
      data: {
        clientId,
        mobile,
        reseller_mobile: reseller,
        tracking_id: 'TEST123',
        name: 'Recipient',
        country: 'India',
        city: 'Delhi',
        state: 'Delhi',
        address: 'Test address',
        pickup_location: 'test',
        pincode: '110001',
        total_items: 1,
        weight: 100,
        package_value: 10,
        updated_at: new Date(),
        courier_service: 'Delhivery',
      },
    })
    assert.equal((await send()).status, 404)
    assert.equal((await lookup()).status, 200)
    assert.equal((await lookup(reseller)).status, 200)
    assert.equal(sends.length, 0)
    process.env.TRACKING_OTP_ENABLED = 'true'
    for (const query of [
      {},
      { view: 'orders' },
      { view: 'orders', page: 2 },
      { reference: 'TEST123' },
      { verified: true },
    ]) {
      const denied = await lookup(mobile, '', query)
      assert.equal(denied.status, 401)
      assert.equal((await denied.json()).code, 'OTP_REQUIRED')
    }
    assert.equal((await send()).status, 503)
    assert.equal((await send('123')).status, 400)
    assert.equal((await send(mobile, { 'sec-fetch-site': 'cross-site' })).status, 403)
    await prisma.fast2sms_settings.create({
      data: { id: 1, generation: randomUUID(), credential: sealKey(apiKey), enabled: false },
    })
    process.env.TRACKING_OTP_MESSAGE_ID = '57381'
    assert.equal((await send()).status, 503)
    process.env.TRACKING_OTP_MESSAGE_ID = '12345'
    const secret = process.env.TRACKING_OTP_SECRET
    delete process.env.TRACKING_OTP_SECRET
    assert.equal((await send()).status, 503)
    process.env.TRACKING_OTP_SECRET = secret
    assert.equal(sends.length, 0)
    console.log('PASS default off, all lookup modes protected, missing configuration fails closed')
    const race = await Promise.all([send('+91 90000 00001'), send()])
    assert.deepEqual(race.map((r) => r.status).sort(), [200, 429])
    assert.equal(sends.length, 1)
    assert.equal(sends[0].numbers, mobile)
    const response = race.find((r) => r.ok)!
    assert.match(response.headers.get('cache-control')!, /no-store/)
    const info = await response.json()
    assert.deepEqual(Object.keys(info).sort(), ['challenge', 'expiresIn', 'retryAfter'])
    const first = sends[0].variables_values
    const row = await prisma.tracking_otp.findFirstOrThrow()
    assert.notEqual(row.mobileHash, mobile)
    assert.notEqual(row.codeHash, first)
    assert.equal((await verify(info.challenge, first, reseller)).status, 400)
    assert.equal((await verify(info.challenge, 'abc123')).status, 400)
    const wrong = first === '000000' ? '999999' : '000000'
    await Promise.all(
      Array.from({ length: 8 }, async () => assert.equal((await verify(info.challenge, wrong)).status, 400)),
    )
    assert.equal((await prisma.tracking_otp.findFirstOrThrow()).attempts, 5)
    assert.equal((await verify(info.challenge, first)).status, 400)
    await expireCooldown()
    const second = await (await send()).json()
    await prisma.tracking_otp.updateMany({ data: { expiresAt: new Date(0) } })
    assert.equal((await verify(second.challenge, sends[1].variables_values)).status, 400)
    await expireCooldown()
    const third = await (await send()).json()
    await expireCooldown()
    const fourth = await (await send()).json()
    assert.notEqual(third.challenge, fourth.challenge)
    assert.equal((await verify(third.challenge, sends[2].variables_values)).status, 400)
    await expireCooldown()
    const limited = await send(mobile, { 'x-real-ip': '192.0.2.2' })
    assert.equal(limited.status, 429)
    assert(Number(limited.headers.get('retry-after')) > 60)
    assert.equal(sends.length, 4)
    console.log(
      'PASS concurrent requests, cooldown, attempt cap, code expiry, resend invalidation and hourly mobile cap',
    )
    const checks = await Promise.all([
      verify(fourth.challenge, sends[3].variables_values),
      verify(fourth.challenge, sends[3].variables_values),
    ])
    assert.deepEqual(checks.map((r) => r.status).sort(), [200, 400])
    const result = checks.find((r) => r.ok)!
    const raw = result.headers.get('set-cookie')!
    assert.match(raw, /HttpOnly/i)
    assert.match(raw, /SameSite=Strict/i)
    assert.match(raw, /Path=\/api\/tracking/)
    const cookie = raw.split(';')[0]
    assert.deepEqual(await result.json(), { verified: true, expiresIn: 600 })
    assert.equal((await lookup(mobile, cookie + 'a')).status, 401)
    assert.equal((await lookup(reseller, cookie)).status, 401)
    assert.equal((await lookup(mobile, cookie, {})).status, 200)
    assert.equal((await lookup(mobile, cookie, { reference: 'TEST123' })).status, 200)
    const grouped = await (await lookup('+91 ' + mobile, cookie)).json()
    assert.equal(grouped.data.ordersByClient[0].orders[0].tracking_id, 'TEST123')
    assert.equal((await lookup(mobile, cookie, { view: 'orders', page: 2 })).status, 404)
    const res = await (await send(reseller)).json()
    const resCookie = (await verify(res.challenge, sends.at(-1)!.variables_values, reseller)).headers
      .get('set-cookie')!
      .split(';')[0]
    const groups = await (await lookup(reseller, resCookie)).json()
    assert.equal(groups.data.ordersByClient[0].orders[0].search_type, 'reseller')
    const forget = await otp(post({ action: 'forget', mobile: reseller }, resCookie, '/otp'))
    assert.equal(forget.status, 200)
    assert.match(forget.headers.get('set-cookie')!, /Max-Age=0/i)
    assert.equal((await lookup(reseller, resCookie)).status, 401)
    assert.equal((await lookup(mobile, cookie)).status, 200)
    await prisma.tracking_otp.updateMany({ data: { sessionExpires: new Date(0) } })
    assert.equal((await lookup(mobile, cookie)).status, 401)
    console.log(
      'PASS atomic single use, browser cookie, normalized customer and reseller scope, pagination and session expiry',
    )
    for (const mode of ['timeout', 'reject']) {
      provider = mode
      const failure = await send(mode === 'timeout' ? '9000000003' : '9000000004')
      assert.equal(failure.status, 503)
      assert.deepEqual(Object.keys(await failure.json()), ['error'])
    }
    assert.equal(await prisma.tracking_otp.count(), 2)
    assert.equal(sends.length, 7)
    await prisma.rate_limits.updateMany({
      where: { key: { startsWith: 'tracking-otp:ip:' } },
      data: { count: 12 },
    })
    assert.equal((await send('9000000005')).status, 429)
    await prisma.rate_limits.updateMany({ where: { key: 'tracking-otp:all' }, data: { count: 100 } })
    assert.equal((await send('9000000005', { 'x-real-ip': '192.0.2.2' })).status, 429)
    assert.equal(sends.length, 7)
    process.env.TRACKING_OTP_ENABLED = 'false'
    assert.equal((await verify(fourth.challenge, first)).status, 404)
    assert.equal((await lookup()).status, 200)
    assert.equal(await prisma.orders.count(), 1)
    assert.equal(await prisma.fast2sms_notifications.count(), 0)
    console.log(
      'PASS provider failures, IP and global limits, rollback and no order or shipment-alert side effects',
    )
  } finally {
    await prisma.$disconnect()
  }
}
run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
