import { randomUUID } from 'node:crypto'
import type { whatsapp_messages as Message } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { configured, open, seal, send, type Envelope } from './meta'
import { context } from './context'
import { closed, processInput, week } from './conversation'
import { book } from './booking'

// PostgreSQL is both the durable inbox and outbox. Claim the first job per client,
// prioritizing shipment settlement over later addresses for duplicate detection.
async function claim() {
  const lease = randomUUID()
  const rows = await prisma.$queryRaw<Message[]>`
    WITH head AS (
      SELECT DISTINCT ON (s."clientId") m.id, m."availableAt"
      FROM whatsapp_messages m JOIN whatsapp_senders s ON s.id=m."senderId"
      WHERE m.state IN ('queued','running')
      ORDER BY s."clientId", (m.state='running') DESC, (m.direction='book') DESC, m.id
    ), job AS (
      SELECT m.id FROM whatsapp_messages m JOIN head h ON m.id=h.id
      WHERE h."availableAt" <= (clock_timestamp() AT TIME ZONE 'UTC') AND m.state IN ('queued','running')
      ORDER BY m.id LIMIT 1 FOR UPDATE OF m SKIP LOCKED
    )
    UPDATE whatsapp_messages m SET state='running',lease=${lease}, attempts=attempts+1,
      "availableAt"=(now() AT TIME ZONE 'UTC')+interval '3 minutes' FROM job WHERE m.id=job.id RETURNING m.*
  `
  return rows[0]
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
      // A verification webhook can carry both identifiers. Use the phone Meta verified when available.
      const target = c.s.verifiedPhone
        ? { to: c.s.verifiedPhone }
        : c.s.identity
          ? { recipient: c.s.identity }
          : null
      if (!target || !c.s.lastInbound || Date.now() - c.s.lastInbound.getTime() >= 86400000)
        await end('window_closed')
      else await end('sent', await send(target, open<Envelope>(m.payload)))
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
    else if (m.direction === 'book') await book(m, c)
    else await processInput(m, c)
  } catch {
    const failed = m.attempts >= 3
    await prisma.$transaction(async (tx) => {
      const saved = await tx.whatsapp_messages.updateMany({
        where,
        data: {
          state: failed ? 'failed' : 'queued',
          lease: null,
          availableAt: new Date(Date.now() + 5000 * m.attempts),
        },
      })
      if (saved.count && failed && m.direction === 'book') {
        await tx.whatsapp_order_requests.updateMany({
          where: { id: m.requestId!, status: 'BOOKING' },
          data: { status: 'FAILED', version: { increment: 1 } },
        })
      }
    })
    console.warn('WhatsApp job deferred', { id: m.id, attempt: m.attempts, failed })
  }
  return true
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
