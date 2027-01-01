import { trackingOrderGroups } from './order-groups'
import { maskedMerchant } from '@/lib/masked-merchant'
import { NextRequest, NextResponse } from 'next/server'
import { trackingMobile } from '@/lib/tracking-mobile'
import { publicTrackingAccess } from './access'
import { prisma } from '@/lib/prisma'
import { applySecurityMiddleware } from '@/lib/security-middleware'

export async function POST(request: NextRequest) {
  try {
    const blocked = await applySecurityMiddleware(request, new NextResponse(), { rateLimit: 'api' })
    if (blocked) return blocked
    const body = await request.json().catch(() => null)
    const mobile = trackingMobile(body?.mobile)
    if (!mobile) {
      return NextResponse.json({ error: 'Enter a valid 10-digit mobile number.' }, { status: 400 })
    }
    // Gate all response shapes, including legacy summary and exact-reference lookups.
    const access = await publicTrackingAccess(request, mobile, body.trackingCode)
    if (!access) {
      return NextResponse.json(
        { error: 'Verify your mobile number with WhatsApp to see your shipments.', code: 'OTP_REQUIRED' },
        { status: 401, headers: { 'Cache-Control': 'private, no-store' } },
      )
    }
    if (access !== 'public') {
      if (body.view !== 'orders' || body.reference !== undefined || body.awb !== undefined)
        return NextResponse.json({ error: 'Invalid tracking request.' }, { status: 400 })
      return await trackingOrderGroups(mobile, body.page ?? 1, access)
    }
    const reference = body.reference ?? ''
    if (typeof reference !== 'string' || reference.trim().length > 128) {
      return NextResponse.json(
        { error: 'Enter a valid order reference or tracking number of up to 128 characters.' },
        { status: 400 },
      )
    }

    const identifier = reference.trim()
    const phoneMatch = { OR: [{ mobile }, { reseller_mobile: mobile }] }
    const summary = { courier_service: true, tracking_status: true, created_at: true } as const
    const headers = { 'Cache-Control': 'private, no-store' }

    if (!identifier && body.view === 'orders') {
      return await trackingOrderGroups(mobile, body.page ?? 1, 'public')
    }

    if (!identifier) {
      const latest = await prisma.orders.findFirst({
        where: phoneMatch,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        select: summary,
      })
      if (!latest) {
        return NextResponse.json({ error: 'No order found. Check the mobile number.' }, { status: 404 })
      }
      return NextResponse.json({ success: true, data: latest }, { headers })
    }

    const matches = await prisma.orders.findMany({
      where: { AND: [phoneMatch, { OR: [{ reference_number: identifier }, { tracking_id: identifier }] }] },
      select: {
        ...summary,
        tracking_id: true,
        clients: { select: { companyName: true } },
      },
      take: 2,
    })
    if (matches.length !== 1) {
      return NextResponse.json(
        { error: 'No unique match. Check the mobile number and full reference or tracking number.' },
        { status: 404 },
      )
    }
    const { clients, ...order } = matches[0]
    return NextResponse.json(
      { success: true, data: { ...order, clientName: maskedMerchant(clients.companyName) } },
      { headers },
    )
  } catch {
    return NextResponse.json({ error: 'Unable to look up tracking right now.' }, { status: 500 })
  }
}
