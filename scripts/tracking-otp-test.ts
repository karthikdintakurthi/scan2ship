// Local integration checks. Use a fresh database. No real provider requests.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { sign } from 'jsonwebtoken'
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
    JWT_SECRET: randomUUID(),
    TRACKING_OTP_MESSAGE_ID: '12345',
    WA_ENABLED: 'false',
  })
  delete process.env.TRACKING_OTP_ENABLED
  delete process.env.TRACKING_OTP_REMEMBER_DAYS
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
  const { POST: staffTrack } = await import('../src/app/api/staff-tracking/route')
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
  const verify = (challenge: string, code: string, number = mobile, remember?: unknown) =>
    otp(post({ action: 'verify', mobile: number, challenge, code, remember }, '', '/otp'))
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
    const firstClient = await prisma.clients.create({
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
    assert.match(raw, /Max-Age=600\b/i)
    const cookie = raw.split(';')[0]
    assert.deepEqual(await result.json(), { verified: true, expiresIn: 600 })
    assert.equal((await lookup(mobile, cookie + 'a')).status, 401)
    assert.equal((await lookup(reseller, cookie)).status, 401)
    assert.equal((await lookup(mobile, cookie, {})).status, 200)
    const exact = await lookup(mobile, cookie, { reference: 'TEST123' })
    assert.equal(exact.status, 200)
    assert.equal((await exact.json()).data.clientName, 'T••••p')
    const grouped = await (await lookup('+91 ' + mobile, cookie)).json()
    assert.equal(grouped.data.ordersByClient[0].clientName, 'T••••p')
    assert.equal(grouped.data.ordersByClient[0].orders[0].tracking_id, 'TEST123')
    assert.equal((await lookup(mobile, cookie, { view: 'orders', page: 2 })).status, 404)
    // The same number is already at its paid send cap. A valid cookie still works.
    const short = await send(mobile, { cookie })
    assert.equal((await short.json()).verified, true)
    assert.equal(short.headers.get('set-cookie'), null)
    const res = await (await send(reseller, { cookie })).json()
    assert(res.challenge)
    const remembered = await verify(res.challenge, sends.at(-1)!.variables_values, reseller, true)
    assert.deepEqual(await remembered.json(), { verified: true, expiresIn: 30 * 86400 })
    const longCookie = remembered.headers.get('set-cookie')!
    assert.match(longCookie, /Max-Age=2592000\b/i)
    assert.match(longCookie, /HttpOnly/i)
    assert.match(longCookie, /SameSite=Strict/i)
    assert.match(longCookie, /Path=\/api\/tracking/)
    const resCookie = longCookie.split(';')[0]
    assert.match(resCookie, /^s2s-tracking=[a-f0-9]{64}$/)
    const where = { challenge: res.challenge }
    const grant = await prisma.tracking_otp.findFirstOrThrow({ where })
    assert(grant.sessionExpires!.getTime() > Date.now() + 29 * 86400000)
    assert.notEqual(grant.sessionHash, resCookie.split('=')[1])
    assert.equal(grant.codeHash, null)
    const ends = new Date(Date.now() + 3600000)
    await prisma.tracking_otp.updateMany({ where, data: { sessionExpires: ends, expiresAt: new Date(0) } })
    const before = await prisma.rate_limits.findUniqueOrThrow({ where: { key: 'tracking-otp:all' } })
    for (const number of [reseller, '+91 ' + reseller, '0' + reseller]) {
      const resumed = await send(number, { cookie: resCookie })
      const data = await resumed.json()
      assert.equal(data.verified, true)
      assert(data.expiresIn > 3500 && data.expiresIn <= 3600)
      assert.equal(resumed.headers.get('set-cookie'), null)
      assert.match(resumed.headers.get('cache-control')!, /no-store/)
    }
    assert.equal((await prisma.tracking_otp.findFirstOrThrow({ where })).sessionExpires?.getTime(), ends.getTime())
    assert.deepEqual(await prisma.rate_limits.findUniqueOrThrow({ where: { key: 'tracking-otp:all' } }), before)
    assert.equal(sends.length, 5)
    assert.equal((await lookup(mobile, resCookie)).status, 401)
    assert.equal((await send(reseller)).status, 429)
    assert.equal((await send(reseller, { cookie: 's2s-tracking=' + 'a'.repeat(64) })).status, 429)
    console.log('PASS remembered browser, mobile binding, fixed expiry and no paid sends or quota use on return')
    const groups = await (await lookup(reseller, resCookie)).json()
    assert.equal(groups.data.ordersByClient[0].clientName, 'T••••p')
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
    // Cleanup removes the forgotten reseller's expired challenge, and neither
    // rejected send should leave a new challenge behind.
    assert.deepEqual(await prisma.tracking_otp.findMany({ select: { challenge: true } }), [
      { challenge: fourth.challenge },
    ])
    assert.equal(sends.length, 7)
    await prisma.rate_limits.updateMany({
      where: { key: { startsWith: 'tracking-otp:ip:' } },
      data: { count: 12 },
    })
    assert.equal((await send('9000000005')).status, 429)
    await prisma.rate_limits.updateMany({ where: { key: 'tracking-otp:all' }, data: { count: 100 } })
    assert.equal((await send('9000000005', { 'x-real-ip': '192.0.2.2' })).status, 429)
    assert.equal(sends.length, 7)
    // A fresh browser can only replace the existing grant by verifying a new code.
    await prisma.rate_limits.updateMany({
      where: { key: { startsWith: 'tracking-otp:' } }, data: { expiresAt: new Date(0) },
    })
    provider = 'accepted'
    const next = await (await send(reseller, { cookie: resCookie })).json()
    assert(next.challenge)
    const firstBrowser = await verify(next.challenge, sends.at(-1)!.variables_values, reseller, true)
    const firstCookie = firstBrowser.headers.get('set-cookie')!.split(';')[0]
    await expireCooldown()
    const replacement = await (await send(reseller)).json()
    assert.equal((await lookup(reseller, firstCookie)).status, 200)
    const secondBrowser = await verify(replacement.challenge, sends.at(-1)!.variables_values, reseller, 'true')
    assert.match(secondBrowser.headers.get('set-cookie')!, /Max-Age=600\b/i)
    assert.equal((await lookup(reseller, firstCookie)).status, 401)
    const replacedCookie = secondBrowser.headers.get('set-cookie')!.split(';')[0]
    assert.equal((await lookup(reseller, replacedCookie)).status, 200)
    await prisma.tracking_otp.updateMany({ data: { sessionExpires: new Date(0) } })
    await expireCooldown()
    assert((await (await send(reseller, { cookie: replacedCookie })).json()).challenge)
    console.log('PASS revoked or expired browser requests OTP, explicit opt-in only, new verification replaces old grant')
    process.env.TRACKING_OTP_ENABLED = 'false'
    assert.equal((await verify(fourth.challenge, first)).status, 404)
    assert.equal((await lookup()).status, 200)
    assert.equal(await prisma.orders.count(), 1)
    assert.equal(await prisma.fast2sms_notifications.count(), 0)
    console.log(
      'PASS provider failures, IP and global limits, rollback and no order or shipment-alert side effects',
    )

    // A reseller can have the same phone in two clients. Even a child user
    // sees other staff's shipments, but only for their signed-in client.
    process.env.TRACKING_OTP_ENABLED = 'true'
    const otherClient = randomUUID()
    const secondClient = await prisma.clients.create({ data: {
      id: otherClient, name: 'Other', companyName: 'Other Store',
      email: otherClient + '@example.test', updatedAt: new Date(),
    } })
    const userId = randomUUID()
    const colleague = randomUUID()
    await prisma.users.createMany({ data: [userId, colleague].map(id => ({
      id, clientId, role: 'child_user', name: 'Staff', email: id + '@example.test', updatedAt: new Date(),
    })) })
    const original = await prisma.orders.findFirstOrThrow({ where: { clientId } })
    await prisma.orders.update({
      where: { id: original.id }, data: { created_by: colleague, sub_group: 'Other team' },
    })
    await prisma.orders.create({ data: {
      clientId: otherClient, mobile, reseller_mobile: reseller, tracking_id: 'OTHER123',
      name: 'Other customer', address: 'Other address', city: 'Delhi', state: 'Delhi', country: 'India',
      pincode: '110001', pickup_location: 'test', weight: 100, total_items: 1, package_value: 10,
      courier_service: 'Delhivery', updated_at: new Date(),
    } })
    const token = sign({ userId }, process.env.JWT_SECRET!, { expiresIn: '5m' })
    const staffRequest = (number: string) => post(
      { mobile: number, view: 'orders', clientId: otherClient }, '', '', { authorization: 'Bearer ' + token },
    )
    const sentBefore = sends.length
    assert.equal((await staffTrack(post({ mobile: reseller }, replacedCookie))).status, 401)
    for (const number of [mobile, reseller]) {
      assert.equal((await track(staffRequest(number))).status, 401)
      const response = await staffTrack(staffRequest(number))
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('set-cookie'), null)
      const groups = (await response.json()).data.ordersByClient
      assert.equal(groups.length, 1)
      assert.equal(groups[0].orders.length, 1)
      assert.equal(groups[0].orders[0].tracking_id, 'TEST123')
      assert.equal(groups[0].orders[0].search_type, number === mobile ? 'customer' : 'reseller')
    }
    await prisma.users.update({ where: { id: userId }, data: { isActive: false } })
    assert.equal((await staffTrack(staffRequest(mobile))).status, 401)
    assert.equal(sends.length, sentBefore)
    console.log('PASS staff login, client-wide lookup, tenant isolation, disabled staff and independent public OTP')
    // Both accounts have orders with identical customer and reseller mobiles.
    const a = String(firstClient.trackingCode)
    const b = String(secondClient.trackingCode)
    assert.match(a, /^[1-9]\d{3}$/)
    assert.match(b, /^[1-9]\d{3}$/)
    assert.notEqual(a, b)
    const scoped = (trackingCode: string) => ({ view: 'orders', trackingCode })
    const startOtp = (trackingCode: unknown, number = mobile, cookie = '') =>
      otp(post({ action: 'send', mobile: number, trackingCode }, cookie, '/otp'))
    await prisma.rate_limits.updateMany({
      where: { key: { startsWith: 'tracking-otp:' } }, data: { expiresAt: new Date(0) },
    })
    for (const invalid of [null, '', '0000', '10000', Number(a), a + ' ', '9999']) {
      assert.equal((await startOtp(invalid)).status, 404)
      assert.equal((await lookup(mobile, '', { view: 'orders', trackingCode: invalid })).status, 401)
    }
    assert.equal(sends.length, sentBefore)
    assert.equal((await lookup(mobile, '', scoped(a))).status, 401)
    async function verifyLink(link: string, other: string, number: string) {
      const challenge = (await (await startOtp(link, number)).json()).challenge
      assert(challenge)
      const code = sends.at(-1)!.variables_values
      const attempt = (trackingCode: string) => otp(post({
        action: 'verify', mobile: number, code, challenge, trackingCode, remember: true,
      }, '', '/otp'))
      assert.equal((await attempt(other)).status, 400)
      assert.equal((await verify(challenge, code, number)).status, 400)
      const verified = await attempt(link)
      assert.equal(verified.status, 200)
      const cookie = verified.headers.get('set-cookie')!.split(';')[0]
      assert(cookie.startsWith('s2s-tracking-' + link + '='))
      assert.equal((await lookup(number, cookie)).status, 401)
      assert.equal((await lookup(number, cookie, scoped(other))).status, 401)
      assert.equal((await lookup(number, cookie.replace('-' + link, '-' + other), scoped(other))).status, 401)
      assert.equal((await lookup(number, cookie.replace('-' + link, ''))).status, 401)
      return cookie
    }
    const grantA = await verifyLink(a, b, mobile)
    assert.equal((await startOtp(b)).status, 429)
    assert.equal((await send()).status, 429)
    assert.equal((await lookup(reseller, grantA, scoped(a))).status, 401)
    assert.equal((await lookup(mobile, grantA, { trackingCode: a })).status, 400)
    assert.equal((await lookup(mobile, grantA, { ...scoped(a), reference: 'OTHER123' })).status, 400)
    await expireCooldown()
    const grantB = await verifyLink(b, a, mobile)
    const grantReseller = await verifyLink(a, b, reseller)
    const both = grantA + '; ' + grantB
    for (const [number, link, browser, expected] of [
      [mobile, a, both, 'TEST123'], [mobile, b, both, 'OTHER123'], [reseller, a, grantReseller, 'TEST123'],
    ]) {
      const resumed = await startOtp(link, number, browser)
      assert.equal((await resumed.json()).verified, true)
      const response = await lookup('+91 ' + number, browser, { ...scoped(link), clientId: otherClient })
      assert.equal(response.status, 200)
      assert.match(response.headers.get('cache-control')!, /no-store/)
      const json = await response.json()
      assert.deepEqual(Object.keys(json.data).sort(), ['more', 'orders'])
      assert.equal(json.data.orders.length, 1)
      assert.equal(json.data.orders[0].tracking_id, expected)
      assert.equal(json.data.orders[0].search_type, number === reseller ? 'reseller' : 'customer')
      assert.doesNotMatch(JSON.stringify(json), /client|merchant|Test Shop|Other Store|••/i)
      assert.equal((await lookup(number, browser, { ...scoped(link), page: 2 })).status, 404)
    }
    assert.equal(sends.length, sentBefore + 3)
    const { shipmentByAwb } = await import('../src/lib/tracking-client')
    assert.equal((await shipmentByAwb(a, 'TEST123'))?.id, original.id)
    assert.equal(await shipmentByAwb(b, 'TEST123'), null)
    assert.equal(await shipmentByAwb(a, 'OTHER123'), null)
    assert.equal(await shipmentByAwb(a, 'TEST'), null)
    assert.equal(await shipmentByAwb(a, ''), null)
    assert.equal(await shipmentByAwb(a, ['TEST123']), null)
    await prisma.orders.update({ where: { id: original.id }, data: {
      tracking_id: 'OLD', delhivery_waybill_number: '000123', reference_number: 'REF123',
    } })
    assert.equal(await shipmentByAwb(a, 'OLD'), null)
    assert.equal(await shipmentByAwb(a, 'REF123'), null)
    assert.equal((await shipmentByAwb(a, '000123'))?.id, original.id)
    const { id: _id, products: _products, ...copy } = original
    await prisma.orders.create({ data: { ...copy, tracking_id: '000123' } })
    assert.equal(await shipmentByAwb(a, '000123'), null)
    const revoke = await otp(post({ action: 'forget', trackingCode: a, mobile }, both, '/otp'))
    assert(revoke.headers.get('set-cookie')!.startsWith('s2s-tracking-' + a + '='))
    assert.equal((await lookup(mobile, both, scoped(a))).status, 401)
    assert.equal((await lookup(mobile, both, scoped(b))).status, 200)
    await prisma.clients.update({ where: { id: otherClient }, data: { isActive: false } })
    assert.equal((await lookup(mobile, both, scoped(b))).status, 401)
    assert.equal((await startOtp(b)).status, 404)
    assert.equal(await shipmentByAwb(b, 'OTHER123'), null)
    console.log('PASS exact public AWB, tenant, inactive, stale, missing and duplicate shipment checks')
    process.env.TRACKING_OTP_ENABLED = 'false'
    assert.equal((await lookup(reseller, grantReseller, scoped(a))).status, 401)
    assert.equal((await startOtp(a)).status, 404)
    console.log('PASS four-digit client links, private results, OTP isolation, quota sharing and revocation')
  } finally {
    await prisma.$disconnect()
  }
}
run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
