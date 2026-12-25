import { randomUUID } from 'node:crypto'
import type { whatsapp_messages as Message } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { configured, open, seal, send, type Envelope } from './meta'
import { destination, react } from './feedback'
import { context, type Context } from './context'
import { closed, processInput, week } from './conversation'
import { book, reportExhaustedBooking } from './booking'
import { notifyWorker } from './queue'

// PostgreSQL is both the durable inbox and outbox. Claim the first job per client,
// prioritizing shipment settlement over later addresses for duplicate detection.
async function claim() {
  const lease = randomUUID()
  const rows = await prisma.$queryRaw<Message[]>`
    WITH head AS (
      SELECT DISTINCT ON (s."clientId") m.id
      FROM whatsapp_messages m JOIN whatsapp_senders s ON s.id=m."senderId"
      WHERE m.state IN ('queued','running')
      ORDER BY s."clientId", (m.state='running') DESC, (m.direction='book') DESC, m.id
    ), job AS (
      SELECT m.id FROM whatsapp_messages m JOIN head h ON m.id=h.id
      -- Match Prisma's timestamp(3) rounding so a newly committed reply is
      -- eligible immediately, even when the next claim is sub-millisecond.
      WHERE m."availableAt" <= (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
        AND m.state IN ('queued','running')
      ORDER BY m.id LIMIT 1 FOR UPDATE OF m SKIP LOCKED
    )
    UPDATE whatsapp_messages m SET state='running',lease=${lease}, attempts=attempts+1,
      "availableAt"=(now() AT TIME ZONE 'UTC')+interval '3 minutes' FROM job WHERE m.id=job.id RETURNING m.*
  `
  return rows[0]
}

// Look up the original address, never the latest correction, confirmation or
// dashboard action. No message IDs are accepted from the text of a request.
async function applyFeedbackAndGetQuote(m: Message, c: Context, body: Envelope) {
  if (!m.requestId) return null
  try {
    const request = await prisma.whatsapp_order_requests.findFirst({
      where: { id: m.requestId, clientId: c.s.clientId, senderId: m.senderId },
      select: {
        status: true,
        version: true,
        orderId: true,
        messages: {
          where: { direction: 'in', senderId: m.senderId },
          orderBy: { id: 'asc' },
          take: 1,
          select: { metaId: true },
        },
      },
    })
    const original = request?.messages[0]?.metaId
    if (!request || !original) return null
    // Old outbox entries can be retried after a newer reply or a cancellation.
    if (
      body.feedback &&
      m.attempts === 1 &&
      body.version === request.version &&
      body.feedback === request.status &&
      (request.status !== 'COMPLETED' || request.orderId)
    ) {
      await react(c, original, request.status)
    }
    return original
  } catch {
    console.warn('WhatsApp address feedback unavailable', { id: m.id })
    return null
  }
}

export async function tick() {
  if (!configured()) throw Error('WhatsApp configuration missing')
  const m = await claim()
  if (!m) return false
  const where = { id: m.id, lease: m.lease }
  const end = (state: string, metaId?: string) =>
    prisma.whatsapp_messages.update({ where, data: { state, metaId, lease: null } })
  try {
    const c = await context(m.senderId)
    if (!c) {
      if (m.direction === 'book')
        await prisma.whatsapp_order_requests.updateMany({
          where: { id: m.requestId!, status: 'BOOKING' },
          data: { status: 'BOOKING_UNCONFIRMED' },
        })
      await end('blocked')
    } else if (m.direction === 'out') {
      const target = destination(c.s)
      if (!target) await end('window_closed')
      else {
        const body = open<Envelope>(m.payload)
        const quote = await applyFeedbackAndGetQuote(m, c, body)
        if (!destination(c.s)) await end('window_closed')
        else await end('sent', await send(target, body, quote))
      }
    } else if (
      m.direction === 'dashboard' &&
      !(await prisma.users.findFirst({
        where: {
          id: open<Envelope>(m.payload).actor || '',
          clientId: c.s.clientId,
          isActive: true,
          OR: [{ id: c.user.id }, { role: 'client_admin' }],
        },
        select: { id: true },
      }))
    )
      await end('blocked')
    else if (m.direction === 'book') {
      const body = open<Envelope>(m.payload)
      if (m.attempts === 1 && body.version && body.version > 1 && destination(c.s))
        await applyFeedbackAndGetQuote(m, c, { ...body, feedback: 'BOOKING' })
      await book(m, c)
    } else await processInput(m, c)
  } catch {
    const failed = m.attempts >= 3
    const delaySeconds = 5 * m.attempts
    const retry = await prisma.$transaction(async (tx) => {
      const saved = await tx.whatsapp_messages.updateMany({
        where,
        data: {
          state: failed ? 'failed' : 'queued',
          lease: null,
          availableAt: new Date(Date.now() + 1000 * delaySeconds),
        },
      })
      if (saved.count && failed && m.direction === 'book') {
        await reportExhaustedBooking(tx, m)
      }
      return saved.count > 0 && !failed
    })
    console.warn('WhatsApp job deferred', { id: m.id, attempt: m.attempts, failed })
    if (retry) await notifyWorker(delaySeconds)
  }
  return true
}

// Leave time for a final AI or carrier call inside the 120s function limit.
// A 3-minute database lease outlives a terminated invocation.
export async function processBatch() {
  const deadline = Date.now() + 35000
  for (let n = 0; n < 8 && Date.now() < deadline; n++) {
    if (!(await tick())) return
  }
  await notifyWorker()
}

export async function maintenance() {
  await prisma.whatsapp_order_requests.updateMany({
    where: { status: { notIn: closed }, expires: { lt: new Date() } },
    data: { status: 'EXPIRED', version: { increment: 1 } },
  })
  await prisma.whatsapp_order_requests.updateMany({
    where: {
      updatedAt: { lt: new Date(Date.now() - 4 * week) },
      status: { in: ['COMPLETED', 'EXPIRED', 'CANCELLED'] },
    },
    data: { details: seal({}) },
  })
  // Retain deduplication keys beyond Meta's delivery retry window.
  await prisma.whatsapp_messages.deleteMany({
    where: { createdAt: { lt: new Date(Date.now() - 4 * week) }, state: { notIn: ['queued', 'running'] } },
  })
}
