import { randomBytes } from 'node:crypto'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { hash } from './meta'
import { captures, parseRules, type FieldRules } from './rules'

const json = (data: unknown, status = 200) =>
  NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } })
const fail = (error: string, status = 400) => json({ error }, status)
const id = (s: unknown) => (typeof s === 'string' ? s.trim().slice(0, 150) : '')

export async function getOrderOptions(clientId: string, allowedPickups?: string[]) {
  const pickup = await prisma.pickup_locations.findMany({
    where: { clientId, ...(allowedPickups ? { id: { in: allowedPickups } } : {}) },
    select: { id: true, label: true },
  })
  const courier = (
    await prisma.courier_services.findMany({
      where: { clientId, isActive: true },
      select: { code: true, name: true },
    })
  ).map((c) => ({ id: c.code, label: c.name }))

  return { pickup, courier }
}

// Called only by the master-admin settings route, scoped to the selected client.
export async function getWhatsAppSettings(clientId: string) {
  const [choices, settings, senders, users] = await Promise.all([
    getOrderOptions(clientId),
    prisma.whatsapp_settings.findUnique({ where: { clientId } }),
    prisma.whatsapp_senders.findMany({
      where: { clientId, active: true },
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
      },
      select: { id: true, name: true },
    }),
  ])
  return { ...choices, settings, senders, users, number: process.env.WA_DISPLAY_NUMBER || '' }
}

export async function saveWhatsAppSettings(clientId: string, b: Record<string, unknown>) {
  if ('clientId' in b) return fail('Choose the client in Client Settings.')
  const action = id(b.action)
  const { pickup, courier } = await getOrderOptions(clientId)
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
    // Older clients saving just the original defaults must not reset the policy.
    let policy: { fieldRules: FieldRules; preventDuplicateReferences: boolean } | undefined
    if ('fieldRules' in b || 'preventDuplicateReferences' in b) {
      try {
        const fieldRules = parseRules(b.fieldRules)
        if ('preventDuplicateReferences' in b && typeof b.preventDuplicateReferences !== 'boolean')
          return fail('Invalid duplicate check.')
        if (b.preventDuplicateReferences && !captures(fieldRules, 'reference_number'))
          return fail('Set order reference to Optional or Mandatory to check duplicates.')
        policy = { fieldRules, preventDuplicateReferences: b.preventDuplicateReferences === true }
      } catch (e) {
        return fail((e as Error).message)
      }
    }
    const data = { ...defaults, ...policy, enabled: b.enabled === true, allowCod: b.allowCod === true }
    await prisma.whatsapp_settings.upsert({
      where: { clientId },
      create: { clientId, ...data },
      update: data,
    })
  } else if (action === 'disable') {
    const changed = await prisma.whatsapp_senders.updateMany({
      where: { clientId, id: id(b.id), active: true },
      data: { active: false, verifiedPhone: null, identity: null, challenge: null },
    })
    if (!changed.count) return fail('Sender not found', 404)
  } else if (action === 'edit') {
    const changed = await prisma.whatsapp_senders.updateMany({
      where: { clientId, id: id(b.id), active: true },
      data: defaults,
    })
    if (!changed.count) return fail('Sender not found', 404)
  } else if (action === 'add') {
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
  } else return fail('Unknown settings action')
  return json({ success: true })
}
