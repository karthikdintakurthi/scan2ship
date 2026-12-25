import { randomBytes, randomUUID } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authorizeUser, PermissionLevel, UserRole } from '@/lib/auth-middleware'
import { configured, hash, open, seal, type Envelope } from '@/lib/whatsapp/meta'
import { closed } from '@/lib/whatsapp/conversation'
import { labels, type Fields } from '@/lib/whatsapp/fields'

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
  const admin = user.role === UserRole.CLIENT_ADMIN
  const { clientId } = user
  const scope = { clientId, ...(admin ? {} : { userId: user.id }) }
  const where = { clientId, sender: scope }
  const pickup = await prisma.pickup_locations.findMany({
    where: { clientId, ...(user.role === 'child_user' ? { id: { in: user.pickupLocations || [] } } : {}) },
    select: { id: true, label: true },
  })
  const courier = (
    await prisma.courier_services.findMany({
      where: { clientId, isActive: true },
      select: { code: true, name: true },
    })
  ).map((c) => ({ id: c.code, label: c.name }))
  if (req.method === 'GET') {
    const page = Math.max(1, Number(req.nextUrl.searchParams.get('page')) || 1)
    const target = req.nextUrl.searchParams.get('id')
    const [settings, senders, users, requests, failures] = await Promise.all([
      prisma.whatsapp_settings.findUnique({ where: { clientId } }),
      prisma.whatsapp_senders.findMany({
        where: scope,
        select: {
          id: true,
          userId: true,
          phone: true,
          verifiedAt: true,
          active: true,
          automatic: true,
          pickup: true,
          courier: true,
          lastInbound: true,
        },
      }),
      prisma.users.findMany({
        where: {
          clientId,
          isActive: true,
          role: { in: ['user', 'child_user', 'client_admin'] },
          ...(admin ? {} : { id: user.id }),
        },
        select: { id: true, name: true },
      }),
      prisma.whatsapp_order_requests.findMany({
        where,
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
    const history = target
      ? await prisma.whatsapp_messages.findMany({
          where: { sender: scope, requestId: target, direction: { not: 'book' } },
          orderBy: { id: 'desc' },
          take: 100,
        })
      : []
    return json({
      settings,
      admin,
      senders,
      users,
      pickup,
      courier,
      failures,
      number: process.env.WA_DISPLAY_NUMBER || '',
      requests: requests.map(({ details, ...r }) => {
        const d = open<Fields>(details)
        return {
          ...r,
          fields: Object.fromEntries(Object.keys(labels).map((k) => [k, d[k] || ''])),
          warning: d._review,
        }
      }),
      history: history
        .reverse()
        .map(({ direction, state, payload, id }) => ({
          direction,
          state,
          id,
          text: open<Envelope>(payload).text,
        })),
    })
  }
  if (!req.headers.get('authorization')?.startsWith('Bearer ')) return fail('Sign in again', 401)
  const b = await req.json()
  const action = id(b.action)
  if (['settings', 'add', 'disable', 'edit'].includes(action)) {
    if (!admin) return fail('Client administrator access required', 403)
    const defaults = {
      pickup: id(b.pickup) || null,
      courier: id(b.courier) || null,
      automatic: b.automatic === true,
    }
    if (
      (defaults.pickup && !pickup.some((p) => p.id === defaults.pickup)) ||
      (defaults.courier && !courier.some((o) => o.id === defaults.courier))
    )
      return fail('Invalid defaults')
    if (action === 'settings') {
      const data = { ...defaults, enabled: b.enabled === true, allowCod: b.allowCod === true }
      await prisma.whatsapp_settings.upsert({
        where: { clientId },
        create: { clientId, ...data },
        update: data,
      })
    } else if (action === 'disable') {
      await prisma.whatsapp_senders.updateMany({
        where: { clientId, id: id(b.id) },
        data: { active: false, verifiedPhone: null, identity: null, challenge: null },
      })
    } else if (action === 'edit') {
      await prisma.whatsapp_senders.updateMany({
        where: { clientId, id: id(b.id), active: true },
        data: defaults,
      })
    } else {
      const userId = id(b.userId)
      const phone = id(b.phone).replace(/[ +()-]/g, '')
      if (!/^[1-9]\d{7,14}$/.test(phone)) return fail('Enter a phone number with country code.')
      if (!(await prisma.whatsapp_settings.findFirst({ where: { clientId, enabled: true } })))
        return fail('Enable WhatsApp and save settings first.')
      if (
        !(await prisma.users.findFirst({
          where: {
            clientId,
            id: userId,
            isActive: true,
            role: { in: ['user', 'child_user', 'client_admin'] },
          },
        }))
      )
        return fail('Choose an active staff member.')
      if (
        await prisma.whatsapp_senders.findFirst({
          where: {
            phone,
            active: true,
            OR: [{ verifiedAt: { not: null } }, { clientId, expires: { gt: new Date() } }],
          },
        })
      )
        return fail('Number unavailable. Revoke any existing link first.')
      const code = randomBytes(12).toString('hex')
      await prisma.whatsapp_senders.create({
        data: {
          ...defaults,
          phone,
          userId,
          clientId,
          challenge: hash(code),
          expires: new Date(Date.now() + 900000),
        },
      })
      return json({ code: 'VERIFY ' + code })
    }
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
