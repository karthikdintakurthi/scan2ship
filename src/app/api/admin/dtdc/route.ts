import { NextRequest, NextResponse } from 'next/server'
import { authorizeSuperAdmin } from '@/lib/auth-middleware'
import { prisma } from '@/lib/prisma'
import { readCredentials, sealCredentials } from '@/lib/dtdc/credentials'

function error(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status })
}

export async function GET(request: NextRequest) {
  const auth = await authorizeSuperAdmin(request)
  if (auth.response) return auth.response
  const clientId = request.nextUrl.searchParams.get('clientId')
  if (!clientId) {
    const clients = await prisma.clients.findMany({
      select: { id: true, companyName: true }, orderBy: { companyName: 'asc' }
    })
    return NextResponse.json({ clients })
  }
  const client = await prisma.clients.findUnique({
    where: { id: clientId },
    select: {
      companyName: true, phone: true, address: true, city: true, state: true, pincode: true,
      pickup_locations: { select: { value: true, label: true }, orderBy: { label: 'asc' } },
      dtdc_accounts: true
    }
  })
  if (!client) return error('Client not found', 404)
  const { dtdc_accounts, ...details } = client
  try {
    const accounts = dtdc_accounts.map(account => {
      const { trackingToken } = readCredentials(account)
      const { credentials: _credentials, ...settings } = account
      return { ...settings, hasTrackingToken: Boolean(trackingToken) }
    })
    return NextResponse.json({ ...details, dtdc_accounts: accounts }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch {
    return error('Unable to read DTDC settings. Check the server encryption key.', 500)
  }
}

export async function PUT(request: NextRequest) {
  const auth = await authorizeSuperAdmin(request)
  if (auth.response) return auth.response
  const body = await request.json().catch(() => null)
  if (!body || typeof body.production !== 'boolean' || typeof body.enabled !== 'boolean' ||
    typeof body.riskSurcharge !== 'boolean') return error('Invalid account settings.')
  const field = (name: string): string => typeof body[name] === 'string' ? body[name].trim() : ''
  const scope = { clientId: field('clientId'), pickup: field('pickup'), production: body.production as boolean }
  const { clientId, pickup } = scope
  const fields = {
    customerCode: field('customerCode'), serviceType: field('serviceType'), commodity: field('commodity'),
    senderName: field('senderName'), phone: field('phone'), address: field('address'),
    city: field('city'), state: field('state'), pincode: field('pincode')
  }
  if (!clientId || !pickup || Object.values(fields).some(v => !v || v.length > 500) ||
    !/^\d{10}$/.test(fields.phone) || !/^[1-9]\d{5}$/.test(fields.pincode)) {
    return error('Complete all booking and sender fields with a 10-digit phone and 6-digit pincode.')
  }
  if (await prisma.pickup_locations.count({ where: { clientId, value: pickup } }) !== 1) {
    return error('Choose a unique pickup location belonging to this client.')
  }
  if ((process.env.ENCRYPTION_KEY?.length ?? 0) < 32) {
    return error('Configure a stable server ENCRYPTION_KEY of at least 32 characters first.', 503)
  }
  try {
    const where = { clientId_pickup_production: scope }
    const existing = await prisma.dtdc_accounts.findUnique({ where })
    const previous = existing && readCredentials(existing)
    const secrets = {
      apiKey: field('apiKey') || previous?.apiKey || '',
      trackingToken: field('trackingToken') || previous?.trackingToken || ''
    }
    if (!/^[!-~]{1,2048}$/.test(secrets.apiKey)) return error('Provide a valid DTDC booking API key.')
    if (!/^[!-~]{1,16384}$/.test(secrets.trackingToken)) {
      return error('Enter the tracking token supplied by DTDC without a Bearer prefix or spaces.')
    }
    const data = { ...fields, enabled: body.enabled, riskSurcharge: body.riskSurcharge,
      credentials: sealCredentials(scope, secrets) }
    await prisma.$transaction(async tx => {
      if (data.enabled) {
        await tx.dtdc_accounts.updateMany({ where: { clientId, pickup, production: !scope.production }, data: { enabled: false } })
      }
      await tx.dtdc_accounts.upsert({ where, create: { ...scope, ...data }, update: data })
      const code = 'dtdc_api'
      if (data.enabled) {
        await tx.courier_services.upsert({
          where: { code_clientId: { code, clientId } },
          create: { id: crypto.randomUUID(), code, clientId, name: 'DTDC API', isActive: true },
          update: { isActive: true, name: 'DTDC API' }
        })
      } else if (!await tx.dtdc_accounts.count({ where: { clientId, enabled: true } })) {
        await tx.courier_services.updateMany({ where: { clientId, code }, data: { isActive: false, isDefault: false } })
      }
    })
    return NextResponse.json({ success: true })
  } catch {
    return error('Unable to save DTDC settings. Check the server encryption key and database migration.', 500)
  }
}
