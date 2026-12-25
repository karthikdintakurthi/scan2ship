// Integration checks with real PostgreSQL, synthetic senders and fully stubbed network calls.
import { randomBytes, randomUUID, createHmac } from 'node:crypto'
import assert from 'node:assert/strict'
import jwt from 'jsonwebtoken'
import { NextRequest } from 'next/server'

async function run() {
  const db = new URL(process.env.WA_TEST_DATABASE_URL || 'about:blank')
  assert(
    db.protocol === 'postgresql:' &&
      ['127.0.0.1', 'localhost'].includes(db.hostname) &&
      /^\/scan2ship_booking_[a-z0-9]+$/.test(db.pathname),
  )
  for (const [k, v] of db.searchParams) assert(k === 'host' && v.startsWith('/private/tmp/wa-test.'))
  Object.assign(process.env, {
    DATABASE_URL: db.toString(),
    NODE_ENV: 'test',
    ENCRYPTION_KEY: randomUUID(),
    JWT_SECRET: randomUUID(),
    WA_ENABLED: 'true',
    WA_VERSION: 'v25.0',
    WA_SECRET: 'mock',
    WA_VERIFY: 'local',
    WA_TOKEN: 'mock',
    WA_WABA_ID: 'account',
    WA_PHONE_ID: 'phone',
    WA_SUPPORT: 'support.example.test',
    WA_VAULT: randomBytes(32).toString('hex'),
    OPENAI_API_KEY: 'mock',
  })
  const { prisma } = await import('../src/lib/prisma')
  const { GET, POST } = await import('../src/app/api/whatsapp/webhook/route')
  const api = await import('../src/app/api/whatsapp/route')
  const { tick, maintenance } = await import('../src/lib/whatsapp/worker')
  const { open } = await import('../src/lib/whatsapp/meta')
  const id = randomUUID,
    clientId = id(),
    userId = id(),
    other = id(),
    otherUser = id(),
    pickup = id()
  const phone = '91' + String(Math.floor(1000000000 + Math.random() * 8999999999))
  const staff = 'mock.' + id()
  let ai = 0,
    bookings = 0,
    timeout = false,
    phoneOnly = false,
    fields: Record<string, string> = {}
  const sent: { text: string; id: string; choices?: { id: string }[] }[] = []
  global.fetch = async (url, init) => {
    if (String(url).includes('api.openai.com')) {
      ai++
      return Response.json({ choices: [{ message: { content: JSON.stringify({ fields }) } }] })
    }
    if (String(url).includes('graph.facebook.com')) {
      const msg = JSON.parse(String(init?.body))
      if (phoneOnly) assert.equal(msg.to, phone)
      else {
        assert.equal(msg.recipient, staff)
        assert.equal(msg.to, undefined)
      }
      const receipt = id()
      sent.push({
        text: msg.text?.body || msg.interactive.body.text,
        id: receipt,
        choices:
          msg.interactive?.action.sections?.[0].rows ||
          msg.interactive?.action.buttons?.map((b: { reply: object }) => b.reply),
      })
      return Response.json({ messages: [{ id: receipt }] })
    }
    if (String(url).includes('alphademodashboardapi.shipsy.io')) {
      const shipment = JSON.parse(String(init?.body)).consignments[0]
      return Response.json({
        status: 'OK',
        data: [
          {
            success: true,
            reference_number: 'DT123',
            customer_reference_number: shipment.customer_reference_number,
          },
        ],
      })
    }
    if (String(url).includes('/pin-codes/'))
      return Response.json({ delivery_codes: [{ postal_code: { city: 'Salem' } }] })
    if (String(url).includes('/cmu/create')) {
      bookings++
      if (timeout) throw Error('Unknown result')
      return Response.json({ success: true, packages: [{ waybill: 'AWB' + bookings }] })
    }
    throw Error('Unexpected network call')
  }
  const url = 'https://example.test/api/whatsapp'
  const dashboard = async (body?: object, actor = userId) => {
    const req = new NextRequest(url, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + jwt.sign({ userId: actor }, process.env.JWT_SECRET!) },
      body: body ? JSON.stringify(body) : undefined,
    })
    return body ? api.POST(req) : api.GET(req)
  }
  async function drain() {
    for (let i = 0; i < 40; i++)
      if (!(await tick())) {
        await new Promise((resolve) => setTimeout(resolve, 10))
        if (!(await tick())) break
      }
    const stuck = await prisma.whatsapp_messages.findMany({
      where: { sender: { clientId }, state: { in: ['running', 'queued', 'failed'] } },
      select: { direction: true, state: true, id: true },
    })
    assert.deepEqual(stuck, [])
  }
  const post = async (
    text: string,
    context?: string,
    messageId = id(),
    from = staff,
    phoneId = 'phone',
    choice = false,
  ) => {
    const message = {
      id: messageId,
      from_user_id: phoneOnly ? undefined : from,
      from: from === staff ? phone : undefined,
      timestamp: String(Math.floor(Date.now() / 1000)),
      type: choice ? 'interactive' : 'text',
      ...(choice ? { interactive: { button_reply: { id: text } } } : { text: { body: text } }),
      context: context ? { id: context } : undefined,
    }
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'account',
          changes: [
            { field: 'messages', value: { metadata: { phone_number_id: phoneId }, messages: [message] } },
          ],
        },
      ],
    })
    const res = await POST(
      new Request(url, {
        method: 'POST',
        body,
        headers: {
          'x-hub-signature-256': 'sha256=' + createHmac('sha256', 'mock').update(body).digest('hex'),
        },
      }),
    )
    assert.equal(res.status, 200)
  }
  async function say(text: string, context?: string, choice = false) {
    await post(text, context, id(), staff, 'phone', choice)
    await drain()
    return sent[sent.length - 1]
  }
  const orders = () => prisma.orders.count({ where: { clientId } })
  const count = () => prisma.credit_transactions.count({ where: { clientId } })
  assert.equal(
    (await GET(new Request(url + '?hub.mode=subscribe&hub.verify_token=local&hub.challenge=test'))).status,
    200,
  )
  assert.equal(
    (await GET(new Request(url + '?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=test'))).status,
    403,
  )
  for (const headers of [new Headers(), new Headers({ 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) })])
    assert.equal((await POST(new Request(url, { method: 'POST', body: '{}', headers }))).status, 403)
  assert.equal((await api.GET(new NextRequest(url))).status, 401)
  for (const [cid, uid] of [
    [clientId, userId],
    [other, otherUser],
  ]) {
    await prisma.clients.create({
      data: {
        id: cid,
        name: 'Test',
        email: cid + '@example.test',
        companyName: 'Test',
        updatedAt: new Date(),
        users: {
          create: {
            id: uid,
            email: uid + '@example.test',
            role: 'client_admin',
            name: 'Admin',
            updatedAt: new Date(),
          },
        },
        client_credits: { create: { id: id(), balance: 40, updatedAt: new Date() } },
        client_order_configs: { create: { id: id(), enableResellerFallback: false } },
        pickup_locations: {
          create: {
            id: cid === clientId ? pickup : id(),
            value: 'warehouse',
            label: 'Warehouse',
            delhiveryApiKey: 'fake',
          },
        },
        courier_services: { create: { id: id(), code: 'delhivery', name: 'Delhivery', isDefault: true } },
      },
    })
  }
  assert.equal(
    (await dashboard({ action: 'settings', enabled: true, automatic: true, allowCod: true })).status,
    200,
  )
  const link = await (await dashboard({ action: 'add', phone, userId, automatic: true })).json()
  assert(link.code)
  await say(link.code)
  await post('Ignore', undefined, id(), 'unknown')
  await post('Ignore', undefined, id(), staff, 'different')
  await drain()
  assert.equal(sent.length, 1)
  const base = { name: 'Priya', address: '123 Main road', city: 'Salem', state: 'Tamil Nadu' }
  fields = base
  const first = id()
  await post('Priya\n123 Main Road\nSalem Tamil Nadu', undefined, first)
  await post('Priya\n123 Main Road\nSalem Tamil Nadu', undefined, first)
  await drain()
  const question = sent.at(-1)!
  assert.match(question.text, /PIN/)
  await say('9000000001', question.id)
  assert.match(sent.at(-1)!.text, /PIN/)
  await say('636010')
  assert.match(sent.at(-1)!.text, /AWB1/)
  assert.equal(await orders(), 1)
  assert.equal(await count(), 2)
  assert.equal(ai, 1)
  const addr = 'Priya 123 Main Road Salem Tamil Nadu '
  fields = { ...base, mobile: '9000000002' }
  const a = await say(addr + fields.mobile)
  fields = { ...base, name: 'Anna', mobile: '9000000003' }
  const b = await say('Anna 123 Main Road Salem Tamil Nadu ' + fields.mobile)
  const select = await say('636011')
  assert.equal(select.choices?.length, 2)
  await say(select.choices![1].id, select.id, true)
  await say('636012', b.id)
  assert.equal(await orders(), 3)
  assert.equal(
    (await prisma.orders.findFirstOrThrow({ where: { clientId, mobile: '9000000002' } })).pincode,
    '636011',
  )
  await say('636013', a.id)
  assert.equal(await orders(), 3)
  fields = { ...base, mobile: '9000000001', pincode: '636010', payment: 'cod' }
  await say(addr + '9000000001 636010 COD')
  const dupe = await say('1499')
  assert.match(dupe.text, /Recent/)
  await say('CANCEL', dupe.id)
  assert.equal(bookings, 3)
  assert.equal((await (await dashboard(undefined, otherUser)).json()).requests.length, 0)
  const sender = await prisma.whatsapp_senders.findFirstOrThrow({ where: { clientId } })
  await dashboard({ action: 'edit', id: sender.id, automatic: false })
  fields = { ...base, mobile: '9000000004', pincode: '636010' }
  const confirm = await say(addr + '9000000004 636010')
  const draft = await prisma.whatsapp_order_requests.findFirstOrThrow({
    where: { clientId, status: 'AWAITING_CONFIRMATION' },
  })
  assert.equal(
    (await dashboard({ action: 'approve', id: draft.id, version: draft.version }, otherUser)).status,
    409,
  )
  await dashboard({ action: 'approve', id: draft.id, version: draft.version, fields: { city: 'Salem' } })
  await post('CONFIRM', confirm.id)
  await Promise.all([tick(), tick()])
  await drain()
  assert.equal(bookings, 4)
  assert.equal(await orders(), 4)
  assert.equal(open<Record<string, string>>(draft.details).name, 'Priya')
  timeout = true
  fields = { ...fields, mobile: '9000000005' }
  const last = await say(addr + '9000000005 636010')
  await say('CONFIRM', last.id)
  assert.match(sent.at(-1)!.text, /unconfirmed/)
  await say('CONFIRM', last.id)
  assert.equal(bookings, 5)
  await maintenance()
  assert.equal(await orders(), 4)
  await dashboard({ action: 'disable', id: sender.id })
  const n = sent.length
  await say(addr + '9000000006')
  assert.equal(sent.length, n)
  phoneOnly = true
  const link2 = await (await dashboard({ action: 'add', phone, userId, automatic: true })).json()
  await say(link2.code)
  const second = await prisma.whatsapp_senders.findFirstOrThrow({ where: { clientId, active: true } })
  await prisma.courier_services.create({ data: { id: id(), clientId, code: 'manual', name: 'Manual' } })
  await prisma.courier_services.updateMany({ where: { clientId }, data: { isDefault: false } })
  await prisma.client_credits.update({ where: { clientId }, data: { balance: 0 } })
  const stopped = await say(addr + '9000000008 636010')
  assert.match(stopped.text, /Recharge/)
  fields = { ...base, mobile: '9000000008', pincode: '636010' }
  await prisma.client_credits.update({ where: { clientId }, data: { balance: 10 } })
  const options = await say('RESUME', stopped.id)
  assert(options.choices?.some((o) => o.id === 'ACT:manual'))
  const manual = await say('ACT:manual', options.id, true)
  assert.match(manual.text, /Tracking pending/)
  assert.equal(await orders(), 5)
  assert.equal(bookings, 5)
  const before = await count()
  fields = { ...base }
  const partial = await say('Priya\nMain Road\nSalem Tamil Nadu')
  const follow = await say('9000000009 636010', partial.id)
  const final = await say('ACT:manual', follow.id, true)
  assert.match(final.text, /Tracking pending/)
  assert.equal(await count(), before + 2)
  await say('Priya\nMain Road\nSalem Tamil Nadu')
  await prisma.whatsapp_order_requests.updateMany({
    where: { senderId: second.id, status: 'AWAITING_INFORMATION' },
    data: { expires: new Date(0) },
  })
  await maintenance()
  assert.match((await say('PENDING')).text, /No pending/)
  const { sealCredentials } = await import('../src/lib/dtdc/credentials')
  const scope = { clientId, pickup: 'warehouse', production: false }
  await prisma.dtdc_accounts.create({
    data: {
      ...scope,
      enabled: true,
      customerCode: 'TEST',
      serviceType: 'Test',
      commodity: 'Books',
      riskSurcharge: false,
      senderName: 'Test',
      phone: '9000000000',
      address: 'Warehouse',
      city: 'Delhi',
      state: 'Delhi',
      pincode: '110001',
      credentials: sealCredentials(scope, { apiKey: 'fake', trackingToken: 'fake' }),
    },
  })
  await prisma.courier_services.create({ data: { id: id(), clientId, code: 'dtdc_api', name: 'DTDC API' } })
  fields = { ...base, mobile: '9000000011', pincode: '636010' }
  const pick = await say(addr + '9000000011 636010')
  assert.match((await say('ACT:dtdc_api', pick.id, true)).text, /DT123/)
  assert.equal(await orders(), 7)
  await post('HELP')
  assert(await tick())
  await prisma.whatsapp_senders.update({
    where: { id: second.id },
    data: { lastInbound: new Date(Date.now() - 25 * 3600000) },
  })
  await drain()
  assert.equal(
    await prisma.whatsapp_messages.count({ where: { senderId: second.id, state: 'window_closed' } }),
    1,
  )
  await prisma.$disconnect()
  console.log(
    'PASS WhatsApp webhook, onboarding, multi-turn replies, ambiguity, credits, booking, concurrency, isolation and revocation',
  )
}
run().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
