// Isolated PostgreSQL integration test. All HTTP calls are intercepted.
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'
import jwt from 'jsonwebtoken'

async function run() {
  const db = new URL(process.env.META_TEST_DATABASE_URL || 'about:blank')
  assert(db.protocol === 'postgresql:' && ['localhost', '127.0.0.1'].includes(db.hostname))
  assert(/^\/scan2ship_booking_[a-z0-9]+$/.test(db.pathname))
  for (const [k, v] of db.searchParams)
    assert(k === 'host' && /^\/private\/tmp\/wa-test\.[a-zA-Z0-9]+$/.test(v))
  const secret = randomUUID()
  const token = randomUUID()
  const phone = '111111111111'
  const account = '222222222222'
  const mobile = '9000000001'
  Object.assign(process.env, {
    DATABASE_URL: db.toString(),
    NODE_ENV: 'test',
    VERCEL_ENV: 'production',
    JWT_SECRET: randomUUID(),
    CRON_SECRET: randomUUID(),
    WA_ENABLED: 'false',
    WA_VERSION: 'v25.0',
    WA_SECRET: secret,
    WA_VERIFY: 'test',
    WA_TOKEN: 'orders-only',
    WA_WABA_ID: account,
    WA_PHONE_ID: '333333333333',
    WA_NOTIFICATION_TOKEN: token,
    WA_NOTIFICATION_WABA_ID: account,
    WA_NOTIFICATION_PHONE_ID: phone,
    WA_OTP_TEMPLATE: 'tracking_otp',
    WA_SHIPMENT_TEMPLATE: 'tracking_alert',
    WA_OTP_LANGUAGE: 'en',
    WA_SHIPMENT_LANGUAGE: 'en_US',
    TRACKING_OTP_PROVIDER: 'meta',
    TRACKING_OTP_ENABLED: 'true',
    TRACKING_OTP_REMEMBER_DAYS: '7',
    TRACKING_OTP_SECRET: randomUUID(),
  })
  const { prisma } = await import('../src/lib/prisma')
  const { POST: receive } = await import('../src/app/api/whatsapp/webhook/route')
  const { POST: otp } = await import('../src/app/api/tracking/otp/route')
  const api = await import('../src/app/api/admin/fast2sms/route')
  const { processTrackingNotifications: work } = await import('../src/lib/fast2sms/worker')
  const { receiptId } = await import('../src/lib/whatsapp/customer-templates')
  const clientId = randomUUID()
  const master = randomUUID()
  const post = (path: string, data: object, headers = {}) =>
    new NextRequest('https://example.test' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(data),
    })
  const auth = { authorization: 'Bearer ' + jwt.sign({ userId: master }, process.env.JWT_SECRET!) }
  const admin = (body: object) => api.POST(post('/api/admin/fast2sms', body, auth))
  const settings = async () =>
    (await api.GET(new NextRequest('https://example.test/api/admin/fast2sms', { headers: auth }))).json()
  const send = (number = mobile) => otp(post('/api/tracking/otp', { action: 'send', mobile: number }))
  const callback = (id: string, status: string, sender = phone, waba = account, signed = true) => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: waba,
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: sender },
                statuses: [{ id, status, errors: [{ code: 131026, message: 'private details' }] }],
                messages: [
                  {
                    id: 'inbound.' + randomUUID(),
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    from: '91' + mobile,
                    type: 'text',
                    text: { body: 'HELP' },
                  },
                ],
              },
            },
          ],
        },
      ],
    }
    const signature = createHmac('sha256', signed ? secret : 'wrong')
      .update(JSON.stringify(payload))
      .digest('hex')
    return receive(post('/api/whatsapp/webhook', payload, { 'x-hub-signature-256': 'sha256=' + signature }))
  }
  const requests: { url: string; auth: string | null; body: string }[] = []
  let reply = 'accept'
  let messageId = ''
  global.fetch = async (url, init) => {
    requests.push({
      url: String(url),
      auth: new Headers(init?.headers).get('authorization'),
      body: String(init?.body),
    })
    messageId = 'wamid.' + randomUUID()
    if (reply === 'early') await callback(messageId, 'delivered')
    if (reply === 'timeout') throw Error('private network details')
    if (reply === 'reject')
      return Response.json({ error: { code: 132000, message: 'private details' } }, { status: 400 })
    return Response.json({ messages: [{ id: messageId }] })
  }
  const receipts = prisma.whatsapp_template_receipts
  const alerts = prisma.fast2sms_notifications
  const order = (tracking_id: string, reseller: string | null = null) =>
    prisma.orders.create({
      data: {
        clientId,
        name: 'Test',
        mobile,
        reseller_mobile: '9000000002',
        reseller_name: reseller,
        tracking_id,
        courier_service: 'manual',
        country: 'India',
        city: 'Pune',
        state: 'MH',
        address: 'Test',
        pickup_location: 'Test',
        pincode: '411001',
        total_items: 1,
        weight: 100,
        package_value: 1,
        updated_at: new Date(),
      },
    })
  const job = (orderId: number) => alerts.findUniqueOrThrow({ where: { orderId } })
  try {
    assert.equal(await prisma.fast2sms_settings.count(), 0)
    assert.equal(await receipts.count(), 0)
    const client = await prisma.clients.create({
      data: {
        id: clientId,
        name: 'Shop',
        companyName: 'Test Shop',
        email: clientId + '@example.test',
        updatedAt: new Date(),
        users: {
          create: {
            id: master,
            name: 'Test',
            role: 'master_admin',
            email: master + '@example.test',
            updatedAt: new Date(),
          },
        },
      },
    })
    process.env.WA_NOTIFICATION_PHONE_ID = process.env.WA_PHONE_ID
    assert.equal((await send()).status, 503)
    process.env.WA_NOTIFICATION_PHONE_ID = phone
    assert.equal(requests.length, 0)
    const result = await send()
    assert.equal(result.status, 200)
    const { challenge } = await result.json()
    const message = JSON.parse(requests[0].body)
    assert.equal(message.to, '91' + mobile)
    assert.equal(message.template.name, 'tracking_otp')
    const [body, button] = message.template.components
    const code = body.parameters[0].text
    assert.match(code, /^\d{6}$/)
    assert.deepEqual(button, {
      type: 'button',
      index: '0',
      sub_type: 'url',
      parameters: [{ type: 'text', text: code }],
    })
    assert.equal((await send()).status, 429)
    assert.equal((await callback(messageId, 'failed', phone, account, false)).status, 403)
    await callback(messageId, 'failed', phone, '999999')
    await callback(messageId, 'failed', '999999')
    assert.equal((await receipts.findFirstOrThrow()).state, 'accepted')
    await callback(messageId, 'delivered')
    await callback(messageId, 'sent')
    assert.equal((await receipts.findFirstOrThrow()).state, 'delivered')
    const verify = () => otp(post('/api/tracking/otp', { action: 'verify', challenge, mobile, code, remember: true }))
    const verified = await verify()
    assert.equal(verified.status, 200)
    assert.match(verified.headers.get('set-cookie')!, /Max-Age=604800\b/i)
    const cookie = verified.headers.get('set-cookie')!.split(';')[0]
    const revisit = await otp(post('/api/tracking/otp', { action: 'send', mobile }, { cookie }))
    assert.equal((await revisit.json()).verified, true)
    assert.equal(requests.length, 1)
    assert.equal((await verify()).status, 400)
    await prisma.whatsapp_settings.create({
      data: {
        clientId,
        enabled: true,
        senders: {
          create: {
            userId: master,
            phone: '91' + mobile,
            verifiedPhone: '91' + mobile,
            verifiedAt: new Date(),
          },
        },
      },
    })
    Object.assign(process.env, {
      WA_ENABLED: 'true',
      VERCEL: '0',
      WA_SUPPORT: 'help@example.test',
      WA_VAULT: 'ab'.repeat(32),
      OPENAI_API_KEY: '',
    })
    assert.equal((await callback(messageId, 'failed', process.env.WA_PHONE_ID)).status, 503)
    process.env.OPENAI_API_KEY = 'test-only'
    assert.equal((await send('9000000003')).status, 200)
    await callback(messageId, 'failed')
    const summary = await settings()
    assert(summary.otpStats.some((s: { reason: string }) => s.reason === 'meta_131026'))
    assert(!JSON.stringify(summary).includes(token))
    assert(!JSON.stringify(await receipts.findMany()).includes(mobile))
    assert.equal(await prisma.whatsapp_messages.count(), 0)
    assert.equal(await prisma.orders.count(), 0)
    assert.equal((await callback(messageId, 'read', process.env.WA_PHONE_ID)).status, 200)
    assert.equal(await prisma.whatsapp_messages.count(), 1)
    assert.equal((await receipts.findUniqueOrThrow({ where: { id: receiptId(messageId)! } })).state, 'failed')
    console.log('PASS independent OTP, single use, signed delivery updates, privacy and number isolation')

    const enable = () => admin({ action: 'enable', provider: 'meta', confirmed: true })
    assert.equal((await admin({ action: 'enable', provider: 'meta' })).status, 400)
    assert.equal((await enable()).status, 200)
    assert.equal((await prisma.fast2sms_settings.findFirstOrThrow()).credential, null)
    assert.equal((await admin({ action: 'enable', provider: 'fast2sms', confirmed: true })).status, 409)
    const first = await order('ABC123', 'Reseller | Store')
    await Promise.all([work(), work()])
    assert.equal(requests.length, 3)
    const alert = JSON.parse(requests[2].body)
    assert.equal(alert.to, '91' + mobile)
    assert.equal(alert.template.name, 'tracking_alert')
    assert.equal(alert.template.language.code, 'en_US')
    assert.deepEqual(alert.template.components, [
      {
        type: 'body',
        parameters: ['R••••e', 'manual', 'ABC123', 'https://app.scan2ship.in/tracking/' + client.trackingCode + '?awb=ABC123'].map((text) => ({
          type: 'text',
          text,
        })),
      },
    ])
    assert.equal((await job(first.id)).requestId, receiptId(messageId))
    await Promise.all(
      ['sent', 'read', 'delivered', 'failed', 'sent'].map((state) => callback(messageId, state)),
    )
    assert.equal((await job(first.id)).state, 'read')
    reply = 'early'
    const second = await order('EARLY')
    await work()
    assert.equal(JSON.parse(requests[3].body).template.components[0].parameters[0].text, 'T••••p')
    assert(!requests.some(request => /Test Shop|Reseller/.test(request.body)))
    assert.equal((await job(second.id)).state, 'delivered')
    reply = 'accept'
    const failed = await order('FAILED')
    await work()
    await callback(messageId, 'failed')
    await callback(messageId, 'sent')
    assert.equal((await job(failed.id)).reason, 'meta_131026')
    assert.equal((await job(failed.id)).state, 'failed')
    console.log('PASS Meta-only shipment enablement, one send, early, concurrent and out-of-order callbacks')

    reply = 'timeout'
    const uncertain = await order('UNCERTAIN')
    await work()
    await work()
    assert.equal((await job(uncertain.id)).state, 'unknown')
    reply = 'reject'
    const rejected = await order('REJECTED')
    await work()
    assert.equal((await job(rejected.id)).reason, 'meta_132000')
    const pending = await order('PAUSED')
    await admin({ action: 'disable' })
    await enable()
    await work()
    assert.equal((await job(pending.id)).state, 'skipped')
    assert.equal(requests.length, 7)
    const challenges = await prisma.tracking_otp.count()
    assert.equal((await send('9000000004')).status, 503)
    assert.equal(await prisma.tracking_otp.count(), challenges)
    const errors = await settings()
    assert(
      errors.otpStats.some(
        (s: { state: string; reason: string }) => s.state === 'rejected' && s.reason === 'meta_132000',
      ),
    )
    assert(!JSON.stringify(errors).includes('private details'))
    assert.equal(requests.length, 8)
    for (const request of requests) {
      assert.equal(request.url, 'https://graph.facebook.com/v25.0/' + phone + '/messages')
      assert.equal(request.auth, 'Bearer ' + token)
    }
    console.log('PASS sanitized failures, no automatic fallback, pause and queue invalidation')
  } finally {
    await prisma.$disconnect()
  }
}
run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
