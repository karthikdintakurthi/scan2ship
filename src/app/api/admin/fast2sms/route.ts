import { randomUUID } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { authorizeUser, PermissionLevel, UserRole } from '@/lib/auth-middleware'
import { applySecurityMiddleware } from '@/lib/security-middleware'
import { prisma } from '@/lib/prisma'
import { parseAlertFilters, validOrderId } from '@/lib/fast2sms/history'
import { templateConfig } from '@/lib/whatsapp/customer-templates'
import { trackingOtpEnabled } from '@/lib/tracking-otp-config'
import { openKey, sealKey } from '@/lib/fast2sms/credentials'

const json = (body: object, status = 200) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })

async function summary() {
  const settings = await prisma.fast2sms_settings.findUnique({
    where: { id: 1 },
    select: { enabled: true, credential: true, provider: true },
  })
  const meta = templateConfig('shipment')
  const otpProvider = process.env.TRACKING_OTP_PROVIDER?.trim() || 'fast2sms'
  const validProvider = otpProvider === 'fast2sms' || (otpProvider === 'meta' && templateConfig('otp'))
  const otpStats = await prisma.whatsapp_template_receipts.groupBy({
    by: ['state', 'reason'],
    where: { kind: 'otp', createdAt: { gte: new Date(Date.now() - 86400000) } },
    _count: true,
  })
  return json({
    configured: !!settings?.credential,
    enabled: !!settings?.enabled,
    provider: settings?.provider ?? 'fast2sms',
    metaTemplate: meta?.name ?? null,
    otpProvider: trackingOtpEnabled() ? (validProvider ? otpProvider : 'invalid') : 'off',
    otpStats: otpStats.map(({ state, reason, _count }) => ({ state, reason, count: _count })),
    recent: [], // Compatibility with older settings tabs.
  })
}

async function alerts(req: NextRequest) {
  const after = req.nextUrl.searchParams.get('after')
  if (after !== null && !validOrderId(after)) {
    return json({ error: 'Invalid alert cursor.' }, 400)
  }
  const filters = parseAlertFilters(req.nextUrl.searchParams)
  if (filters.error) return json({ error: filters.error }, 400)
  const size = 25
  const rows = await prisma.fast2sms_notifications.findMany({
    where: filters.where,
    orderBy: [{ createdAt: 'desc' }, { orderId: 'desc' }],
    ...(after ? { cursor: { orderId: Number(after) }, skip: 1 } : {}),
    take: size + 1,
    select: { orderId: true, clientId: true, createdAt: true, state: true, reason: true, requestId: true },
  })
  // The picker must cover clients beyond the first page. Omit credentials and contact details.
  const clients = after
    ? undefined
    : await prisma.clients.findMany({
        select: { id: true, companyName: true },
        orderBy: [{ companyName: 'asc' }, { id: 'asc' }],
      })
  return json({
    clients,
    alerts: rows.slice(0, size),
    next: rows.length > size ? rows[size - 1].orderId : null,
  })
}

async function handle(req: NextRequest) {
  try {
    const blocked = await applySecurityMiddleware(req, new NextResponse(), {
      rateLimit: 'api',
      cors: true,
      securityHeaders: true,
    })
    if (blocked) return blocked
    const auth = await authorizeUser(req, {
      requiredRole: UserRole.MASTER_ADMIN,
      requiredPermissions: [PermissionLevel.ADMIN],
      requireActiveUser: true,
      requireActiveClient: false,
    })
    if (!auth.user) return auth.response
    if (auth.user.role !== UserRole.MASTER_ADMIN) return json({ error: 'Master admin only.' }, 403)
    if (req.method === 'GET') {
      if (req.nextUrl.searchParams.get('view') === 'alerts') return await alerts(req)
      return await summary()
    }
    if (!req.headers.get('authorization')?.startsWith('Bearer '))
      return json({ error: 'Sign in again.' }, 401)
    const body = await req.json().catch(() => null)
    if (body?.action === 'saveKey') {
      const value = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
      if (!/^[!-~]{8,512}$/.test(value)) return json({ error: 'Enter a valid Fast2SMS API key.' }, 400)
      const credential = sealKey(value)
      await prisma.fast2sms_settings.upsert({
        where: { id: 1 },
        create: { id: 1, generation: randomUUID(), credential },
        update: { credential },
      })
    } else if (body?.action === 'enable') {
      if (body.confirmed !== true) return json({ error: 'Confirm customer consent before enabling.' }, 400)
      if ((process.env.CRON_SECRET?.length || 0) < 16)
        return json({ error: 'Configure CRON_SECRET before enabling.' }, 503)
      const provider = body.provider ?? 'fast2sms'
      if (provider !== 'meta' && provider !== 'fast2sms') return json({ error: 'Invalid provider.' }, 400)
      if (provider === 'meta' && !templateConfig('shipment'))
        return json({ error: 'Configure the Meta notification sender and shipment template first.' }, 503)
      const saved = await prisma.fast2sms_settings.findUnique({ where: { id: 1 } })
      if (saved?.enabled && saved.provider !== provider)
        return json({ error: 'Pause alerts before switching providers.' }, 409)
      if (provider === 'fast2sms') {
        if (!saved?.credential) return json({ error: 'Save an API key first.' }, 400)
        openKey(saved.credential)
      }
      // Prisma db push creates tables but cannot install the assignment trigger.
      const [trigger] = await prisma.$queryRaw<{ installed: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.orders'::regclass
          AND tgname = 'fast2sms_first_tracking' AND tgenabled IN ('O', 'A')) AS installed
      `
      if (!trigger.installed) return json({ error: 'Install the Fast2SMS tracking migration first.' }, 503)
      const result = saved
        ? await prisma.fast2sms_settings.updateMany({
            where: { id: 1, generation: saved.generation, updatedAt: saved.updatedAt },
            data: { enabled: true, provider, ...(!saved.enabled && { generation: randomUUID() }) },
          })
        : await prisma.fast2sms_settings.createMany({
            data: [{ id: 1, enabled: true, provider, generation: randomUUID() }], skipDuplicates: true,
          })
      if (!result.count) return json({ error: 'Settings changed. Refresh and try again.' }, 409)
    } else if (body?.action === 'disable' || body?.action === 'removeKey') {
      // Rotate the generation so work from before a pause cannot be sent after reactivation.
      await prisma.fast2sms_settings.updateMany({
        where: { id: 1 },
        data: {
          enabled: false,
          generation: randomUUID(),
          ...(body.action === 'removeKey' && { credential: null }),
        },
      })
    } else return json({ error: 'Unknown action.' }, 400)
    return await summary()
  } catch {
    return json(
      { error: 'Unable to access tracking alert settings. Check the migration and provider configuration.' },
      503,
    )
  }
}

export const GET = handle
export const POST = handle
