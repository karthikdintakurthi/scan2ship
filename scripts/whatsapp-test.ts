// Integration checks with real PostgreSQL, synthetic senders and fully stubbed network calls.
import { randomBytes, randomUUID, createHash, createHmac } from 'node:crypto'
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
    VERCEL: '1',
    VERCEL_REGION: 'iad1',
    VERCEL_DEPLOYMENT_ID: 'dpl_localtest',
    VERCEL_OIDC_TOKEN: jwt.sign({ sub: 'test' }, randomUUID(), { expiresIn: '1h' }),
    CRON_SECRET: randomUUID(),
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
  delete process.env.VERCEL_OIDC_TOKEN_FILE
  const { prisma } = await import('../src/lib/prisma')
  const { POST: consume } = await import('../src/app/api/whatsapp/queue/route')
  const { GET: recover } = await import('../src/app/api/whatsapp/recover/route')
  const { GET: cleanup } = await import('../src/app/api/whatsapp/maintenance/route')
  const cron = (key = process.env.CRON_SECRET) =>
    new Request('https://example.test/cron', { headers: { Authorization: 'Bearer ' + key } })
  const { GET, POST } = await import('../src/app/api/whatsapp/webhook/route')
  const api = await import('../src/app/api/whatsapp/route')
  const clientSettings = await import('../src/app/api/admin/settings/clients/[id]/route')
  const allClients = await import('../src/app/api/admin/client-configurations/route')
  const systemSettings = await import('../src/app/api/admin/system-config/route')
  const adminSettings = await import('../src/app/api/admin/settings/clients/[id]/whatsapp/route')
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
    identityOnly = false,
    fields: Record<string, string> = {}
  const reactions: { message_id: string; emoji: string }[] = []
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64')
  const photo = { id: '43210987', mime_type: 'image/png', sha256: createHash('sha256').update(png).digest('base64') }
  const mediaUrl = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=' + photo.id
  let downloads = 0
  let transcript = ''
  let ambiguous = false
  let rejectBooking = false
  let rejectQuote = false
  let rejectReaction = false
  const sent: { text: string; id: string; quote?: string; choices?: { id: string }[] }[] = []
  // Exercise the real SDK's publish, CloudEvent parsing and acknowledgement.
  // Only the queue service's HTTP boundary is simulated.
  const signals: { id: string; body: string; delay: number }[] = []
  let offline = false,
    failReply = false,
    acknowledged = 0
  const topic = 'scan2ship-whatsapp'
  function delivery(signal: (typeof signals)[number]) {
    return consume(
      new Request('https://example.test/api/whatsapp/queue', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'ce-type': 'com.vercel.queue.v2beta',
          'ce-vqsqueuename': topic,
          'ce-vqsconsumergroup': 'test',
          'ce-vqsmessageid': signal.id,
          'ce-vqsreceipthandle': id(),
          'ce-vqsregion': 'iad1',
        },
        body: signal.body,
      }),
    )
  }
  global.fetch = async (url, init) => {
    if (String(url).startsWith('https://iad1.vercel-queue.com/')) {
      if (init?.method === 'DELETE') {
        acknowledged++
        return new Response(null, { status: 204 })
      }
      assert.equal(init?.method, 'POST')
      assert(String(url).endsWith('/' + topic))
      if (offline) throw Error('Simulated queue outage')
      const body = new TextDecoder().decode(init.body as Uint8Array)
      assert.deepEqual(JSON.parse(body), { version: 1 })
      const messageId = id()
      signals.push({ id: messageId, body, delay: Number(new Headers(init.headers).get('Vqs-Delay-Seconds')) })
      return Response.json({ messageId })
    }
    if (String(url).includes('api.openai.com')) {
      ai++
      const content = JSON.parse(String(init?.body)).messages[1].content
      if (Array.isArray(content)) {
        assert.equal(content[1].image_url.url, 'data:image/png;base64,' + png.toString('base64'))
        assert(!String(init?.body).includes(mediaUrl))
        return Response.json({ choices: [{ message: { content: JSON.stringify({ fields, transcript, ambiguous }) } }] })
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify({ fields }) } }] })
    }
    if (String(url) === 'https://graph.facebook.com/v25.0/' + photo.id + '?phone_number_id=phone' || String(url) === mediaUrl) {
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer mock')
      assert.equal(init?.redirect, 'error')
      assert.equal(init?.cache, 'no-store')
      if (String(url) !== mediaUrl) return Response.json({ ...photo, url: mediaUrl, file_size: png.length })
      downloads++
      return new Response(png, { headers: { 'content-type': 'image/png' } })
    }
    if (String(url).includes('graph.facebook.com')) {
      if (failReply) return new Response(null, { status: 503 })
      const msg = JSON.parse(String(init?.body))
      assert.equal(msg.to, identityOnly ? undefined : phone)
      assert.equal(msg.recipient, identityOnly ? staff : undefined)
      const receipt = id()
      if (msg.type === 'reaction') {
        if (rejectReaction) throw Error('Simulated reaction outage')
        reactions.push(msg.reaction)
        return Response.json({ messages: [{ id: receipt }] })
      }
      if (rejectQuote && msg.context) return Response.json({ error: { code: 131009 } }, { status: 400 })
      sent.push({
        quote: msg.context?.message_id,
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
      if (rejectBooking) return Response.json({ success: false, packages: [{ status: 'Fail' }] })
      if (timeout) throw Error('Unknown result')
      return Response.json({ success: true, packages: [{ waybill: 'AWB' + bookings }] })
    }
    throw Error('Unexpected network call')
  }
  const url = 'https://example.test/api/whatsapp'
  const dashboard = async (body?: object, actor = userId, query = '') => {
    const req = new NextRequest(url + query, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + jwt.sign({ userId: actor }, process.env.JWT_SECRET!) },
      body: body ? JSON.stringify(body) : undefined,
    })
    return body ? api.POST(req) : api.GET(req)
  }
  async function drainSignal() {
    const signal = signals.shift()
    assert(signal)
    const prior = acknowledged
    assert.equal((await delivery(signal)).status, 200)
    assert.equal(acknowledged, prior + 1)
  }
  async function drain() {
    for (let i = 0; i < 40 && signals.length; i++) {
      assert.equal(signals[0].delay, 0)
      await drainSignal()
    }
    assert.equal(signals.length, 0)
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
    attachment?: 'image' | 'document',
  ) => {
    const message = {
      id: messageId,
      from_user_id: phoneOnly ? undefined : from,
      from: !identityOnly && from === staff ? phone : undefined,
      timestamp: String(Math.floor(Date.now() / 1000)),
      type: attachment || (choice ? 'interactive' : 'text'),
      ...(attachment
        ? { [attachment]: { ...photo, caption: text || undefined } }
        : choice ? { interactive: { button_reply: { id: text } } } : { text: { body: text } }),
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
  const master = id()
  await prisma.users.create({
    data: {
      id: master,
      email: master + '@example.test',
      name: 'Master',
      role: 'master_admin',
      clientId,
      updatedAt: new Date(),
    },
  })
  const adminRequest = (actor: string, body?: object, method = 'POST') =>
    new NextRequest('http://localhost/api/admin/settings/clients/' + other + '/whatsapp', {
      method: body ? method : 'GET',
      headers: { Authorization: 'Bearer ' + jwt.sign({ userId: actor }, process.env.JWT_SECRET!) },
      body: body ? JSON.stringify(body) : undefined,
    })
  const manage = (target: string, body?: object, actor = master) =>
    adminSettings[body ? 'POST' : 'GET'](adminRequest(actor, body), {
      params: Promise.resolve({ id: target }),
    })
  const enable = { action: 'settings', enabled: true, automatic: true, allowCod: true }
  // Historical credentials can still exist in either generic config table.
  const legacy = { key: 'FAST2SMS_WHATSAPP_API_KEY', category: 'general', value: 'legacy-test-only' }
  const archived = { key: 'old-template', category: 'WhatsApp', value: 'legacy-test-only' }
  const current = { key: 'example-courier', category: 'courier', value: 'active-test-only' }
  for (const row of [legacy, archived, current]) {
    await prisma.client_config.create({ data: { ...row, id: id(), clientId: other, updatedAt: new Date() } })
    await prisma.system_config.create({ data: { ...row, id: id(), updatedAt: new Date() } })
  }
  const otherParams = { params: Promise.resolve({ id: other }) }
  const clientResponse = await clientSettings.GET(adminRequest(master), otherParams)
  const savedKeyMask = (await clientResponse.clone().json()).config.pickupLocations[0].delhiveryApiKey
  assert.equal(savedKeyMask, '••••')
  const listResponse = await allClients.GET(adminRequest(master))
  const systemResponse = await systemSettings.GET(adminRequest(master))
  for (const response of [clientResponse, listResponse, systemResponse]) {
    assert.equal(response.status, 200)
    const body = await response.text()
    assert(!body.includes(legacy.key) && !body.includes(archived.key) && !body.includes(legacy.value))
    assert(body.includes(current.key))
  }
  for (const old of [legacy, archived]) {
    const body = { configs: [{ key: old.key, category: 'general', value: 'changed' }] }
    assert.equal((await clientSettings.PUT(adminRequest(master, body, 'PUT'), otherParams)).status, 400)
    assert.equal((await systemSettings.POST(adminRequest(master, body))).status, 400)
    const existing = await prisma.system_config.findUniqueOrThrow({ where: { key: old.key } })
    const update = { configs: [{ id: existing.id, value: 'changed' }] }
    assert.equal((await systemSettings.PUT(adminRequest(master, update, 'PUT'))).status, 400)
    assert.equal(
      (await prisma.system_config.findUniqueOrThrow({ where: { id: existing.id } })).value,
      old.value,
    )
  }
  assert.equal(
    (
      await systemSettings.POST(
        adminRequest(master, { configs: [{ ...current, type: 'string', value: 'updated' }] }),
      )
    ).status,
    200,
  )
  // Only master admins can read or mutate the configuration, even for the caller's own tenant.
  const restricted = ['super_admin', 'user', 'child_user'].map((role) => ({
    id: id(),
    email: role + '@example.test',
    name: role,
    role,
    clientId,
    updatedAt: new Date(),
  }))
  await prisma.users.createMany({ data: restricted })
  for (const actor of [userId, ...restricted.map((u) => u.id)]) {
    assert.equal((await manage(clientId, undefined, actor)).status, 403)
    assert.equal((await manage(clientId, enable, actor)).status, 403)
    assert.equal((await dashboard(undefined, actor, '?view=settings')).status, 403)
    for (const action of ['settings', 'add', 'edit', 'disable']) {
      assert.equal((await dashboard({ action }, actor)).status, 403)
    }
  }
  assert.equal((await manage(other, undefined, userId)).status, 403)
  assert.equal((await manage(other, enable, userId)).status, 403)
  assert.equal((await manage(id())).status, 404)
  assert.equal((await manage(other, { ...enable, clientId })).status, 400)
  const otherConfig = await (await manage(other)).json()
  assert.deepEqual(
    otherConfig.users.map((u: { id: string }) => u.id),
    [otherUser],
  )
  assert.equal(otherConfig.requests, undefined)
  assert.equal(otherConfig.history, undefined)
  const otherPickup = otherConfig.pickup[0].id
  assert.notEqual(otherPickup, pickup)
  assert.equal((await manage(other, { ...enable, pickup })).status, 400)
  assert.equal((await manage(other, { ...enable, courier: 'missing' })).status, 400)
  assert.equal((await manage(other, { ...enable, pickup: otherPickup, courier: 'delhivery' })).status, 200)
  assert.equal((await dashboard()).status, 200)
  assert.equal((await (await dashboard()).json()).orderingEnabled, false)
  const add = { action: 'add', userId: otherUser, phone: '919000000099' }
  assert.equal((await manage(other, { ...add, userId })).status, 400)
  assert.match((await (await manage(other, add)).json()).code, /^VERIFY [a-f0-9]{24}$/)
  const linked = (await (await manage(other)).json()).senders[0]
  assert.equal(linked.challenge, undefined)
  assert.equal((await manage(clientId, { action: 'disable', id: linked.id })).status, 404)
  assert.equal((await manage(clientId, { action: 'edit', id: linked.id })).status, 404)
  assert.equal(
    (await manage(other, { action: 'edit', id: linked.id, pickup: otherPickup, automatic: true })).status,
    200,
  )
  const locations = [
    { id: otherPickup, name: 'Renamed warehouse', value: 'warehouse', delhiveryApiKey: savedKeyMask },
    { id: pickup, name: 'New', value: 'new' },
  ]
  assert.equal(
    (
      await clientSettings.PUT(adminRequest(master, { pickupLocations: locations }, 'PUT'), {
        params: Promise.resolve({ id: other }),
      })
    ).status,
    200,
  )
  const renamed = await prisma.pickup_locations.findUniqueOrThrow({ where: { id: otherPickup } })
  assert.equal(renamed.delhiveryApiKey, 'fake')
  const saved = await (await manage(other)).json()
  assert.equal(saved.settings.courier, 'delhivery')
  assert.equal(saved.settings.pickup, otherPickup)
  assert.equal(saved.senders[0].pickup, otherPickup)
  assert.equal(saved.senders[0].automatic, true)
  assert.equal(saved.pickup.find((o: { id: string }) => o.id === otherPickup).label, 'Renamed warehouse')
  assert.equal(
    saved.pickup.some((o: { id: string }) => o.id === pickup),
    false,
  )
  assert.equal((await manage(other, { action: 'disable', id: linked.id })).status, 200)
  assert.equal((await manage(other, { action: 'approve', id: linked.id })).status, 400)
  assert.equal((await manage(clientId, enable)).status, 200)
  const link = await (await manage(clientId, { action: 'add', phone, userId, automatic: true })).json()
  assert(link.code)
  // Signed, ignored messages and verification should only log fixed outcomes.
  const info = console.info
  const outcomes: unknown[][] = []
  try {
    console.info = (...args: unknown[]) => {
      if (args[0] === 'WhatsApp webhook outcomes:') outcomes.push(args)
      else info(...args)
    }
    await post(link.code, undefined, id(), staff, 'other-phone')
    await post('VERIFY ' + randomBytes(12).toString('hex'))
    await post('private test text')
    assert.equal(signals.length, 0)
    await post(link.code)
  } finally {
    console.info = info
  }
  assert.deepEqual(
    outcomes,
    ['phone_mismatch', 'verify_unmatched_or_expired', 'unlinked_sender', 'verified'].map((label) => [
      'WhatsApp webhook outcomes:', label,
    ]),
  )
  console.log('PASS signed webhook diagnostics use only fixed labels')
  assert.equal(signals.length, 1)
  const duplicate = signals[0]
  await drain()
  assert.equal((await delivery(duplicate)).status, 200)
  await post('Ignore', undefined, id(), 'unknown')
  await post('Ignore', undefined, id(), staff, 'different')
  assert.equal(signals.length, 0)
  await drain()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].quote, undefined)
  assert.equal(reactions.length, 0)
  await post('', undefined, id(), 'unknown', 'phone', false, 'image')
  await post('', undefined, id(), staff, 'different', false, 'image')
  assert.equal(signals.length, 0)
  assert.equal(downloads, 0)
  const base = { name: 'Priya', address: '123 Main road', city: 'Salem', state: 'Tamil Nadu' }
  fields = base
  const first = id()
  await post('Priya\n123 Main Road\nSalem Tamil Nadu', undefined, first)
  await post('Priya\n123 Main Road\nSalem Tamil Nadu', undefined, first)
  assert.equal(signals.length, 1)
  await drain()
  const question = sent.at(-1)!
  assert.match(question.text, /PIN/)
  assert.equal(question.quote, first)
  assert.deepEqual(reactions, [
    { message_id: first, emoji: '⏳' },
    { message_id: first, emoji: '❓' },
  ])
  await say('9000000001', question.id)
  assert.match(sent.at(-1)!.text, /PIN/)
  await say('636010')
  const success = sent.at(-1)!
  assert.match(success.text, /AWB1/)
  assert.equal(success.quote, first)
  assert(reactions.every((x) => x.message_id === first))
  assert.equal(reactions.at(-1)?.emoji, '✅')
  const firstOrder = await prisma.orders.findFirstOrThrow({ where: { clientId } })
  const receiptLinks = /View order:|Download waybill:|https?:\/\/|\/view-orders\/|download=waybill/i
  assert(success.text.includes('✅ *Order #' + firstOrder.id + ' created*'))
  assert.match(success.text, /Courier: /)
  assert.doesNotMatch(success.text, receiptLinks)
  const orderRoute = await import('../src/app/api/orders/[id]/route')
  const labelRoute = await import('../src/app/api/orders/[id]/waybill/route')
  const orderParams = { params: Promise.resolve({ id: String(firstOrder.id) }) }
  for (const route of [orderRoute, labelRoute]) {
    assert.equal((await route.GET(adminRequest(otherUser), orderParams)).status, 404)
    assert.equal((await route.GET(new NextRequest(url), orderParams)).status, 401)
    const allowed = await route.GET(adminRequest(userId), orderParams)
    assert.equal(allowed.status, 200)
    if (route === labelRoute) {
      assert.match(allowed.headers.get('content-disposition') || '', /attachment/)
      assert.match(await allowed.text(), /Priya/)
    }
  }
  console.log('PASS original-address feedback, link-free receipt and tenant-scoped waybill')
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
  assert.equal(sent.at(-1)?.quote, a.quote)
  assert.notEqual(a.quote, b.quote)
  await say('636012', b.id)
  assert.equal(sent.at(-1)?.quote, b.quote)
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
  assert.equal(reactions.at(-1)?.emoji, '⚠️')
  await say('CANCEL', dupe.id)
  assert.deepEqual(reactions.at(-1), { message_id: dupe.quote, emoji: '🚫' })
  assert.equal(bookings, 3)
  assert.equal((await (await dashboard(undefined, otherUser)).json()).requests.length, 0)
  const sender = await prisma.whatsapp_senders.findFirstOrThrow({ where: { clientId } })
  const inbox = await (await dashboard()).json()
  assert.equal(inbox.orderingEnabled, true)
  for (const key of ['settings', 'senders', 'users', 'admin', 'number']) assert.equal(key in inbox, false)
  const completed = inbox.requests.find((r: { orderId: number | null }) => r.orderId)
  assert.equal(completed.staffName, 'Admin')
  assert.equal(completed.sender, undefined)
  assert.equal(completed.senderId, undefined)
  assert((await (await dashboard(undefined, userId, '?id=' + completed.id)).json()).history.length > 0)
  for (const actor of restricted) {
    const ownInbox = await (await dashboard(undefined, actor.id, '?id=' + completed.id)).json()
    assert.equal(ownInbox.requests.length, 0)
    assert.equal(ownInbox.history.length, 0)
  }
  assert.equal((await dashboard({ action: 'disable', id: sender.id })).status, 403)
  assert.equal(
    (await manage(clientId, { action: 'edit', id: sender.id, automatic: false }, userId)).status,
    403,
  )
  assert.equal((await (await manage(clientId)).json()).senders[0].automatic, true)
  await manage(clientId, { action: 'edit', id: sender.id, automatic: false })
  fields = { ...base, mobile: '9000000004', pincode: '636010' }
  const confirm = await say(addr + '9000000004 636010')
  assert.equal(reactions.at(-1)?.emoji, '🟠')
  const draft = await prisma.whatsapp_order_requests.findFirstOrThrow({
    where: { clientId, status: 'AWAITING_CONFIRMATION' },
  })
  assert.equal(
    (await dashboard({ action: 'approve', id: draft.id, version: draft.version }, otherUser)).status,
    409,
  )
  await dashboard({ action: 'approve', id: draft.id, version: draft.version, fields: { city: 'Salem' } })
  assert.equal(signals.length, 1)
  await post('CONFIRM', confirm.id)
  assert.equal(signals.length, 2)
  const concurrent = await Promise.all(signals.splice(0).map(delivery))
  assert(concurrent.every((res) => res.status === 200))
  await drain()
  assert.equal(bookings, 4)
  assert.equal(await orders(), 4)
  assert.equal(open<Record<string, string>>(draft.details).name, 'Priya')
  timeout = true
  fields = { ...fields, mobile: '9000000005' }
  const last = await say(addr + '9000000005 636010')
  await say('CONFIRM', last.id)
  assert.match(sent.at(-1)!.text, /unconfirmed/)
  assert.match(sent.at(-1)!.text, /Do not rebook/)
  assert.deepEqual(reactions.at(-1), { message_id: last.quote, emoji: '⚠️' })
  assert(!sent.at(-1)!.text.includes('/view-orders/'))
  await say('CONFIRM', last.id)
  assert.equal(bookings, 5)
  await maintenance()
  assert.equal(await orders(), 4)
  await manage(clientId, { action: 'disable', id: sender.id })
  const n = sent.length
  await say(addr + '9000000006')
  assert.equal(sent.length, n)
  phoneOnly = true
  const link2 = await (await manage(clientId, { action: 'add', phone, userId, automatic: true })).json()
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
  rejectReaction = true
  rejectQuote = true
  const manual = await say('ACT:manual', options.id, true)
  rejectReaction = false
  rejectQuote = false
  assert.equal(manual.quote, undefined)
  assert.doesNotMatch(manual.text, receiptLinks)
  console.log('PASS reaction and quote failures leave manual booking and receipt intact')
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
  assert.equal((await cleanup(cron('incorrect'))).status, 401)
  assert.equal((await cleanup(cron())).status, 204)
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
  // Process only HELP here so the next tick can test the expired reply window.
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
  await manage(clientId, { action: 'disable', id: second.id })
  phoneOnly = false
  identityOnly = true
  const hidden = await (await manage(clientId, { action: 'add', phone, userId, automatic: true })).json()
  assert(hidden.code)
  assert.match((await say(hidden.code)).text, /linked to Scan2Ship/)

  // A definitive rejection must be distinct from a timeout, even with a phone-hidden sender.
  await prisma.client_credits.update({ where: { clientId }, data: { balance: 30 } })
  fields = { ...base, mobile: '9000000012', pincode: '636010' }
  const rejected = await say(addr + fields.mobile + ' 636010')
  rejectBooking = true
  const failedReceipt = await say('ACT:delhivery', rejected.id, true)
  rejectBooking = false
  assert.match(failedReceipt.text, /❌ .*Order not created/)
  assert.equal(failedReceipt.quote, rejected.quote)
  assert.deepEqual(reactions.at(-1), { message_id: rejected.quote, emoji: '❌' })
  assert(!failedReceipt.text.includes('/view-orders/'))
  assert.equal(await orders(), 7)
  await say('CANCEL', failedReceipt.id)
  // A delayed retry of an old prompt cannot overwrite the cancellation.
  const reactionCount = reactions.length
  await prisma.whatsapp_messages.update({
    where: { metaId: rejected.id },
    data: { state: 'queued', attempts: 0, availableAt: new Date(0) },
  })
  assert(await tick())
  assert.equal(reactions.length, reactionCount)
  assert.equal(await orders(), 7)
  console.log('PASS rejection, cancellation, phone-hidden reactions and stale retry protection')

  // Reproduce exhausted delivery attempts without contacting any carrier.
  // Roll back each fixture so the real test requests and debits are untouched.
  const { reportExhaustedBooking } = await import('../src/lib/whatsapp/booking')
  const rollback = new Error('rollback fixture')
  for (const status of ['COMPLETED', 'BOOKING_UNCONFIRMED', 'FAILED']) {
    const job = await prisma.whatsapp_messages.findFirstOrThrow({
      where: {
        direction: 'book',
        request: { clientId, status: status === 'FAILED' ? 'CANCELLED' : status },
      },
    })
    await assert.rejects(
      prisma.$transaction(async (tx) => {
        await tx.whatsapp_order_requests.update({
          where: { id: job.requestId! },
          data: { status: 'BOOKING', orderId: null },
        })
        const key = 'recovery:' + job.key
        await reportExhaustedBooking(tx, { ...job, key })
        const message = await tx.whatsapp_messages.findUniqueOrThrow({ where: { key: 'out:' + key } })
        const receipt = open<{ feedback: string; text: string }>(message.payload)
        assert.equal(receipt.feedback, status)
        assert.equal(receipt.text.includes('✅ *Order #'), status === 'COMPLETED')
        assert.doesNotMatch(receipt.text, receiptLinks)
        throw rollback
      }),
      (error: unknown) => error === rollback,
    )
  }
  console.log('PASS final attempt distinguishes saved orders, uncertain bookings and confirmed failures')

  timeout = false
  const mandatory = { mode: 'mandatory' }
  const rules = {
    reference_number: { ...mandatory, label: 'Invoice No' },
    product_details: { ...mandatory, label: 'Packing list' },
    weight: mandatory,
  }
  const policy = { ...enable, courier: 'delhivery', fieldRules: rules, preventDuplicateReferences: true }
  assert.equal((await manage(clientId, policy, userId)).status, 403)
  assert.equal(
    (await manage(clientId, { ...policy, fieldRules: { mobile: { mode: 'optional' } } })).status,
    400,
  )
  assert.equal((await manage(clientId, policy)).status, 200)
  assert.equal((await manage(clientId, { ...enable, courier: 'delhivery' })).status, 200)
  assert.deepEqual((await (await manage(clientId)).json()).settings.fieldRules, rules)
  assert.deepEqual((await (await manage(other)).json()).settings.fieldRules, {})
  const beforeRules = await orders()
  const beforeBookings = bookings
  // No defaults or ungrounded model guesses may satisfy the mandatory fields.
  fields = {
    ...base,
    mobile: '9000000020',
    pincode: '636010',
    weight: '100',
    reference_number: 'invented',
    product_details: 'invented',
  }
  const ask = await say(addr + fields.mobile + ' 636010')
  assert.match(ask.text, /Invoice No/)
  assert.match(ask.text, /Packing list/)
  assert.match(ask.text, /Weight/)
  const waiting = (await (await dashboard()).json()).requests.find((row: { id: string }) =>
    ask.text.includes(row.id),
  )
  assert.equal(waiting.fields.weight, '')
  assert.equal(waiting.fields.reference_number, '')
  await dashboard({
    action: 'approve',
    id: waiting.id,
    version: waiting.version,
    fields: { _provided: 'weight,reference_number' },
  })
  await drain()
  assert.equal(bookings, beforeBookings)
  const followUp = await say('Invoice No: 00123456\nWeight: 0.5 kg', sent.at(-1)!.id)
  assert.match(followUp.text, /Packing list/)
  assert.doesNotMatch(followUp.text, /Invoice No/)
  assert.equal(await orders(), beforeRules)
  const receipt = await say('Blue & gold saree, 2 pieces', followUp.id)
  assert.match(receipt.text, /Reference: 00123456/)
  assert.doesNotMatch(receipt.text, receiptLinks)
  assert.equal(receipt.quote, ask.quote)
  const savedOrder = await prisma.orders.findFirstOrThrow({ where: { clientId, mobile: fields.mobile } })
  assert.equal(savedOrder.reference_number, '00123456-' + fields.mobile)
  assert.equal(savedOrder.weight, 500)
  assert.equal(savedOrder.product_details, 'Blue & gold saree, 2 pieces')
  assert.notEqual(savedOrder.product_description, savedOrder.product_details)
  const waybill = await labelRoute.GET(adminRequest(userId), {
    params: Promise.resolve({ id: String(savedOrder.id) }),
  })
  assert.equal(waybill.status, 200)
  const html = await waybill.text()
  assert.match(html, /00123456-9000000020/)
  assert.match(html, /Blue &amp; gold saree, 2 pieces/)
  fields = { ...base, mobile: '9000000021', pincode: '636010' }
  const repeated = await say(
    addr + fields.mobile + ' 636010\nOrder ID: 00123456\nProduct: Silver necklace\nWeight: 250g',
  )
  assert.match(repeated.text, /already used/)
  assert.equal(bookings, beforeBookings + 1)
  const fixed = await say('INV-0021', repeated.id)
  assert.match(fixed.text, /Reference: INV-0021/)
  assert.equal(bookings, beforeBookings + 2)
  // Re-check a tightened rule between input processing and the carrier call.
  fields = { ...base, mobile: '9000000022', pincode: '636010' }
  await post(addr + fields.mobile + ' 636010\nOrder ID: INV-22\nProduct: Earrings\nWeight: 250g')
  assert(await tick())
  assert.equal(
    (await manage(clientId, { ...policy, fieldRules: { ...rules, payment: mandatory } })).status,
    200,
  )
  await drain()
  assert.match(sent.at(-1)!.text, /Payment/)
  assert.equal(bookings, beforeBookings + 2)
  await say('CANCEL', sent.at(-1)!.id)
  assert.equal(
    (
      await manage(clientId, {
        ...policy,
        automatic: false,
        fieldRules: { reference_number: { mode: 'optional' }, product_details: mandatory },
      })
    ).status,
    200,
  )
  fields = { ...base, mobile: '9000000023', pincode: '636010' }
  const preview = await say(addr + fields.mobile + ' 636010\nOrder ID: INV-23\nProduct: Green necklace')
  assert.match(preview.text, /Confirm these details/)
  assert.match(preview.text, /INV-23/)
  assert.match(preview.text, /Green necklace/)
  await say('CANCEL', preview.id)
  fields = { ...base, mobile: '9000000024', pincode: '636010' }
  const packing = await say(addr + fields.mobile + ' 636010')
  assert.match(packing.text, /Product details/)
  assert.doesNotMatch(packing.text, /Order reference/)
  const items = '1 necklace\n2 bangles\n1 gift box'
  const listConfirmation = await say(items, packing.id)
  assert(listConfirmation.text.includes(items))
  assert.match(listConfirmation.text, /Confirm these details/)
  await say('CANCEL', listConfirmation.id)
  // A bare numeric reference must keep leading zeroes. Explicit references
  // belonging to another tenant do not block this client.
  await prisma.shipment_bookings.create({
    data: { clientId: other, requestKey: id(), fingerprint: id(), reference: '000042-9000000099' },
  })
  assert.equal(
    (await manage(clientId, { ...policy, fieldRules: { reference_number: mandatory } })).status,
    200,
  )
  fields = { ...base, mobile: '9000000025', pincode: '636010' }
  const askRef = await say(addr + fields.mobile + ' 636010')
  assert.match(askRef.text, /Order reference/)
  assert.match((await say('000042', askRef.id)).text, /Reference: 000042/)
  assert.equal(bookings, beforeBookings + 3)
  assert.equal(
    (await manage(clientId, { ...enable, fieldRules: {}, preventDuplicateReferences: false })).status,
    200,
  )
  console.log(
    'PASS client policies, mandatory follow-ups, duplicate blocking, label printing and booking revalidation',
  )

  // Photos, including captionless screenshots and files, use the same verified
  // sender, order settings, pending questions and durable booking claim as text.
  assert.equal((await manage(clientId, policy)).status, 200)
  const startingOrders = await orders()
  const startingBookings = bookings
  const wallet = () => prisma.client_credits.findUniqueOrThrow({ where: { clientId } })
  await prisma.client_credits.update({ where: { clientId }, data: { balance: 20 } })
  const imageCharges = () => prisma.credit_transactions.findMany({
    where: { clientId, feature: 'IMAGE_PROCESSING' }, select: { amount: true, description: true },
  })
  const sendPhoto = (caption = '', messageId = id(), type: 'image' | 'document' = 'image') =>
    post(caption, undefined, messageId, staff, 'phone', false, type)
  const photoId = id()
  transcript = 'Priya\n123 Main Road\nSalem Tamil Nadu\n9000000031\nInvoice No: 636010'
  fields = { ...base, mobile: '9000000031', pincode: '636010', product_details: 'invented' }
  await sendPhoto('', photoId)
  await sendPhoto('', photoId)
  assert.equal(downloads, 0)
  assert.equal(signals.length, 1)
  await drain()
  const photoQuestion = sent.at(-1)!
  assert.equal(photoQuestion.quote, photoId)
  assert.match(photoQuestion.text, /PIN/)
  assert.match(photoQuestion.text, /Packing list/)
  assert.match(photoQuestion.text, /Weight/)
  assert.doesNotMatch(photoQuestion.text, /Invoice No/)
  assert.equal(downloads, 1)
  assert.equal((await wallet()).balance, 18)
  assert.equal(await orders(), startingOrders)
  const fileId = id()
  fields = { ...base, mobile: '9000000032', pincode: '636010', courier: 'manual' }
  transcript = 'Priya\n123 Main Road\nSalem Tamil Nadu\n9000000032\n636010'
  await sendPhoto('Invoice No: IMG-32\nPacking list: Gold earrings\nWeight: 200 g', fileId, 'document')
  await drain()
  assert.equal(sent.at(-1)!.quote, fileId)
  assert.match(sent.at(-1)!.text, /Order #/)
  assert.equal((await wallet()).balance, 15)
  const completedPhoto = await say('636010\nPacking list: Green saree\nWeight: 250 g', photoQuestion.id)
  assert.equal(completedPhoto.quote, photoId)
  assert.match(completedPhoto.text, /Order #/)
  assert.equal((await wallet()).balance, 14)
  assert.equal(bookings, startingBookings + 2)
  assert.equal(await orders(), startingOrders + 2)
  assert.equal(downloads, 2)
  const photoOrder = await prisma.orders.findFirstOrThrow({ where: { clientId, mobile: '9000000031' } })
  assert.equal(photoOrder.product_details, 'Green saree')
  assert.equal(photoOrder.reference_number, '636010-9000000031')
  const chargesForImages = await imageCharges()
  assert.equal(chargesForImages.length, 2)
  assert(chargesForImages.every(row => row.amount === 2 && row.description.startsWith('WhatsApp image WA')))
  const requestForImage = await prisma.whatsapp_order_requests.findFirstOrThrow({
    where: { clientId, orderId: photoOrder.id },
  })
  const imageInbox = await (await dashboard(undefined, userId, '?id=' + requestForImage.id)).json()
  assert(imageInbox.history.some((row: { text: string }) => row.text === '[Image]'))
  assert(!JSON.stringify(imageInbox).includes(mediaUrl) && !JSON.stringify(imageInbox).includes(png.toString('base64')))
  ambiguous = true
  await sendPhoto()
  await drain()
  assert.match(sent.at(-1)!.text, /single readable address/)
  assert.equal((await wallet()).balance, 14)
  assert.equal(await orders(), startingOrders + 2)
  ambiguous = false
  await prisma.client_credits.update({ where: { clientId }, data: { balance: 1 } })
  const lowId = id()
  await sendPhoto('Invoice No: IMG-33\nPacking list: Earrings\nWeight: 100 g', lowId)
  await drain()
  assert.match(sent.at(-1)!.text, /Recharge/)
  assert.equal(downloads, 3)
  await prisma.client_credits.update({ where: { clientId }, data: { balance: 20 } })
  fields = { ...base, mobile: '9000000033', pincode: '636010' }
  transcript = 'Priya\n123 Main Road\nSalem Tamil Nadu\n9000000033\n636010'
  const resumedPhoto = await say('RESUME', sent.at(-1)!.id)
  assert.match(resumedPhoto.text, /Confirm these details/)
  assert.equal(resumedPhoto.quote, lowId)
  assert.equal(downloads, 4)
  assert.equal((await wallet()).balance, 18)
  assert.match((await say('CONFIRM', resumedPhoto.id)).text, /Order #/)
  assert.equal((await wallet()).balance, 17)
  // With no client-specific requirements, a clear image alone can book automatically.
  assert.equal((await manage(clientId, { ...enable, courier: 'delhivery', fieldRules: {} })).status, 200)
  // Vision transcribed the whole screenshot but omitted the unlabelled
  // first-line name and last-line phone from its structured response.
  fields = { address: '123 Main Road', city: 'Salem', state: 'Tamil Nadu', pincode: '636010' }
  transcript = 'Priya Kumar\n123 Main Road\nSalem,Tamil Nadu,636010\n9000000034'
  await sendPhoto()
  await drain()
  assert.match(sent.at(-1)!.text, /Order #/)
  assert.equal(bookings, startingBookings + 4)
  const screenshotOrder = await prisma.orders.findFirstOrThrow({ where: { clientId, mobile: '9000000034' } })
  assert.equal(screenshotOrder.name, 'Priya Kumar')
  assert.equal((await wallet()).balance, 14)
  assert.equal((await imageCharges()).length, 4)
  assert.equal((await manage(clientId, { ...enable, fieldRules: {}, preventDuplicateReferences: false })).status, 200)
  console.log('PASS WhatsApp photos, screenshots, captions, missing details, two concurrent drafts, ambiguity, resume and wallet')

  // A committed job survives a failed publish. Only authenticated cron runs can reclaim it.
  const initialReplies = sent.length
  offline = true
  await post('HELP')
  offline = false
  assert.equal(signals.length, 0)
  assert.equal((await recover(cron('wrong'))).status, 401)
  const secret = process.env.CRON_SECRET
  delete process.env.CRON_SECRET
  assert.equal((await recover(cron('undefined'))).status, 401)
  process.env.CRON_SECRET = secret
  assert.equal(sent.length, initialReplies)
  assert.equal((await recover(cron())).status, 204)
  assert.equal(sent.length, initialReplies + 1)

  // Simulate a terminated function. A valid lease blocks concurrent queue and
  // cron deliveries, an expired lease can be recovered exactly once.
  await post('HELP')
  const abandoned = await prisma.whatsapp_messages.findFirstOrThrow({
    where: { state: 'queued', sender: { clientId } },
  })
  const where = { id: abandoned.id }
  await prisma.whatsapp_messages.update({
    where,
    data: { state: 'running', lease: id(), availableAt: new Date(Date.now() + 180000) },
  })
  await drainSignal()
  assert.equal((await recover(cron())).status, 204)
  assert.equal(sent.length, initialReplies + 1)
  await prisma.whatsapp_messages.update({ where, data: { availableAt: new Date(0) } })
  await Promise.all([recover(cron()), delivery(duplicate), recover(cron())])
  await drain()
  assert.equal(sent.length, initialReplies + 2)

  // Delayed notifications must respect the database backoff. Advance only the
  // synthetic job's timestamp to simulate the retry, without a real timer.
  failReply = true
  await post('HELP')
  await drainSignal()
  assert.deepEqual(
    signals.map((s) => s.delay),
    [5],
  )
  const delayed = await prisma.whatsapp_messages.findFirstOrThrow({
    where: { state: 'queued', direction: 'out', sender: { clientId } },
  })
  assert.equal((await recover(cron())).status, 204)
  assert.equal(sent.length, initialReplies + 2)
  const delayedId = { id: delayed.id }
  for (const delay of [5, 10]) {
    assert.equal(signals[0].delay, delay)
    await prisma.whatsapp_messages.update({ where: delayedId, data: { availableAt: new Date(0) } })
    await drainSignal()
  }
  assert.equal(signals.length, 0)
  const failed = await prisma.whatsapp_messages.findUniqueOrThrow({ where: delayedId })
  assert.equal(failed.attempts, 3)
  assert.equal(failed.state, 'failed')
  failReply = false
  assert.equal((await dashboard({ action: 'retryMessage', id: delayed.id })).status, 200)
  await drainSignal()
  assert.equal(sent.length, initialReplies + 3)
  assert.equal(signals.length, 0)

  // One remaining notification must continue a backlog past the bounded batch.
  for (let i = 0; i < 6; i++) await post('HELP')
  signals.splice(1)
  await drainSignal()
  assert.equal(signals.length, 1)
  await drain()
  assert.equal(sent.length, initialReplies + 9)
  console.log(
    'PASS Vercel SDK delivery, delayed retries, continuation, lease recovery, cron auth and queue outage',
  )

  // A deployment with WhatsApp disabled must still support the normal web order flow.
  await post('HELP')
  process.env.WA_ENABLED = 'false'
  const verify = (params: string) => GET(new Request(url + '?' + params))
  const valid = 'hub.mode=subscribe&hub.verify_token=local&hub.challenge=000123'
  delete process.env.WA_TOKEN
  const verified = await verify(valid)
  assert.equal(verified.status, 200)
  assert.equal(verified.headers.get('cache-control'), 'no-store')
  assert.equal(await verified.text(), '000123')
  assert.equal((await verify(valid.replace('local', 'wrong'))).status, 403)
  assert.equal((await verify(valid.replace('subscribe', 'other'))).status, 403)
  assert.equal((await verify(valid.replace('000123', ''))).status, 403)
  assert.equal((await verify(valid.replace('local', ''))).status, 403)
  delete process.env.WA_VERIFY
  assert.equal((await verify(valid)).status, 503)
  process.env.WA_VERIFY = 'local'
  process.env.WA_TOKEN = 'mock'
  console.log('PASS webhook verification while WhatsApp is disabled and without a messaging token')
  const pending = signals.shift()!
  assert.equal((await delivery(pending)).status, 204)
  assert.equal((await recover(cron())).status, 204)
  assert.equal((await cleanup(cron())).status, 204)
  assert.equal(sent.length, initialReplies + 9)
  assert.equal(await prisma.whatsapp_messages.count({ where: { state: 'queued', sender: { clientId } } }), 1)
  assert.equal((await dashboard()).status, 503)
  assert.equal((await POST(new Request(url, { method: 'POST', body: '{}' }))).status, 503)
  const web = await import('../src/app/api/orders/route')
  const tracking = await import('../src/app/api/tracking/route')
  const headers = {
    Authorization: 'Bearer ' + jwt.sign({ userId }, process.env.JWT_SECRET!),
    'Idempotency-Key': id(),
    'Content-Type': 'application/json',
  }
  const mobile = '8' + String(Math.floor(100000000 + Math.random() * 900000000))
  const webOrder = {
    name: 'Web order',
    mobile,
    address: 'Main Road',
    city: 'Salem',
    state: 'Tamil Nadu',
    country: 'India',
    pincode: '636010',
    courier_service: 'delhivery',
    pickup_location: 'warehouse',
    weight: 250,
    total_items: 1,
    package_value: 100,
    is_cod: false,
    skip_tracking: true,
  }
  const webUrl = 'http://localhost/api/orders'
  const submit = () =>
    web.POST(
      new NextRequest(webUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(webOrder),
      }),
    )
  const webOrderCount = await orders()
  const charges = () => prisma.credit_transactions.count({ where: { clientId } })
  const initialCharges = await charges()
  const created = await submit()
  assert.equal(created.status, 200)
  const { order } = await created.json()
  const replay = await (await submit()).json()
  assert.equal(replay.replay, true)
  assert.equal(replay.order.id, order.id)
  assert.equal(await orders(), webOrderCount + 1)
  assert.equal(await charges(), initialCharges + 1)
  const list = await web.GET(new NextRequest(webUrl + '?search=' + mobile, { headers }))
  assert.equal(list.status, 200)
  const visible = (await list.json()).orders
  assert.deepEqual(
    visible.map((row: { id: number }) => row.id),
    [order.id],
  )
  assert.equal(visible[0].source, undefined)
  const summary = await tracking.POST(
    new NextRequest('http://localhost/api/tracking', {
      method: 'POST',
      body: JSON.stringify({ mobile }),
    }),
  )
  assert.equal(summary.status, 200)
  assert.deepEqual(Object.keys((await summary.json()).data).sort(), [
    'courier_service',
    'created_at',
    'tracking_status',
  ])
  console.log(
    'PASS WhatsApp disabled, web order creation, retry, single debit, order search and public tracking',
  )
  await prisma.$disconnect()
  console.log(
    'PASS master-admin settings, restricted client inbox, WhatsApp webhook, onboarding, multi-turn replies, ambiguity, credits, booking, concurrency, isolation and revocation',
  )
}
run().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
