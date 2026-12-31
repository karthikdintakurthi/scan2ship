import { randomUUID } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authorizeUser, PermissionLevel, UserRole } from '@/lib/auth-middleware'
import { configured, open, seal, type Envelope } from '@/lib/whatsapp/meta'
import { getOrderOptions } from '@/lib/whatsapp/settings'
import { notifyWorker } from '@/lib/whatsapp/queue'
import { closed } from '@/lib/whatsapp/conversation'
import { labels, type Fields } from '@/lib/whatsapp/fields'
import { applyRequirements, captures, fieldNames, parseRules } from '@/lib/whatsapp/rules'

const json = (data: unknown, status = 200) =>
  NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } })
const fail = (error: string, status = 400) => json({ error }, status)
const id = (s: unknown) => (typeof s === 'string' ? s.trim().slice(0, 150) : '')

async function handle(req: NextRequest) {
  if (!configured()) return fail('WhatsApp is not configured on this server.', 503)
  const { user, response } = await authorizeUser(req, {
    requiredRole: UserRole.CHILD_USER,
    requiredPermissions: [PermissionLevel.WRITE],
  })
  if (!user) return response!
  const clientAdmin = user.role === UserRole.CLIENT_ADMIN
  const { clientId } = user
  const scope = { clientId, ...(clientAdmin ? {} : { userId: user.id }) }
  const where = { clientId, sender: scope }
  if (req.method === 'GET') {
    const page = Math.max(1, Number(req.nextUrl.searchParams.get('page')) || 1)
    const target = req.nextUrl.searchParams.get('id')
    if (req.nextUrl.searchParams.get('view') === 'settings') {
      return fail('WhatsApp settings require a master admin.', 403)
    }
    // Keep the inbox independent of the allowlist and client/sender defaults.
    const [choices, availability, requests, failures] = await Promise.all([
      getOrderOptions(clientId, user.role === UserRole.CHILD_USER ? user.pickupLocations || [] : undefined),
      prisma.whatsapp_settings.findUnique({
        where: { clientId },
        select: { enabled: true, fieldRules: true },
      }),
      prisma.whatsapp_order_requests.findMany({
        where,
        select: {
          id: true,
          orderId: true,
          status: true,
          version: true,
          missing: true,
          details: true,
          updatedAt: true,
          sender: { select: { userId: true } },
        },
        orderBy: { updatedAt: 'desc' },
        take: 30,
        skip: (page - 1) * 30,
      }),
      prisma.whatsapp_messages.findMany({
        where: { sender: scope, state: 'failed', direction: { in: ['in', 'out'] } },
        select: { id: true, requestId: true, direction: true, createdAt: true },
        take: 10,
        orderBy: { id: 'desc' },
      }),
    ])
    const staff = await prisma.users.findMany({
      where: { clientId, isActive: true, id: { in: requests.map((r) => r.sender.userId) } },
      select: { id: true, name: true },
    })
    const names = new Map(staff.map((u) => [u.id, u.name]))
    const history = target
      ? await prisma.whatsapp_messages.findMany({
          where: { sender: scope, requestId: target, direction: { not: 'book' } },
          orderBy: { id: 'desc' },
          take: 100,
        })
      : []
    const rules = parseRules(availability?.fieldRules ?? {})
    const fieldLabels = fieldNames(rules)
    for (const key of ['reference_number', 'product_details'] as const) {
      if (!captures(rules, key)) delete fieldLabels[key]
    }
    return json({
      ...choices,
      fieldLabels,
      orderingEnabled: availability?.enabled ?? false,
      failures,
      requests: requests.map(({ details, sender, ...r }) => {
        const d = open<Fields>(details)
        if (!closed.includes(r.status)) applyRequirements(d, rules)
        return {
          ...r,
          staffName: names.get(sender.userId) || 'Inactive user',
          fields: Object.fromEntries(Object.keys(labels).map((k) => [k, d[k] || ''])),
          warning: d._review,
        }
      }),
      history: history.reverse().map(({ direction, state, payload, id }) => {
        const message = open<Envelope>(payload)
        return { direction, state, id, text: message.image ? ('[Image] ' + message.text).trim() : message.text }
      }),
    })
  }
  if (!req.headers.get('authorization')?.startsWith('Bearer ')) return fail('Sign in again', 401)
  const b = await req.json()
  const action = id(b.action)
  if (['settings', 'add', 'disable', 'edit'].includes(action)) {
    return fail('WhatsApp settings require a master admin.', 403)
  } else if (action === 'retryMessage') {
    const result = await prisma.whatsapp_messages.updateMany({
      where: {
        id: Number(b.id),
        sender: { ...scope, active: true },
        direction: { in: ['in', 'out'] },
        state: 'failed',
      },
      data: { state: 'queued', attempts: 0, availableAt: new Date() },
    })
    if (!result.count) return fail('Message no longer available', 409)
  } else if (['approve', 'cancel', 'resume'].includes(action)) {
    const r = await prisma.whatsapp_order_requests.findFirst({
      where: {
        ...where,
        id: id(b.id),
        version: Number(b.version),
        expires: { gt: new Date() },
        status: { notIn: closed },
      },
    })
    if (!r) return fail('The request changed. Refresh before continuing.', 409)
    if (
      !(await prisma.whatsapp_senders.findFirst({
        where: { ...scope, id: r.senderId, active: true, settings: { enabled: true } },
      }))
    )
      return fail('Sender or client is disabled', 403)
    const text = action === 'approve' ? 'CONFIRM' : action.toUpperCase()
    await prisma.whatsapp_messages.create({
      data: {
        direction: 'dashboard',
        key: randomUUID(),
        senderId: r.senderId,
        requestId: r.id,
        payload: seal({
          text,
          action,
          version: r.version,
          actor: user.id,
          fields: action === 'approve' ? b.fields : undefined,
        }),
      },
    })
  } else return fail('Unknown action')
  await notifyWorker()
  return json({ success: true })
}

async function safe(req: NextRequest) {
  try {
    return await handle(req)
  } catch {
    return fail('Could not process WhatsApp request. Check configuration and retry.', 500)
  }
}
export const GET = safe
export const POST = safe
