import { delhiveryWaybill, isDelhiveryCourier, isSingleWaybill } from '@/lib/delhivery/courier'
import { NextRequest, NextResponse } from 'next/server'
import { trackingMobile, trackingPhoneMatch, type TrackingGroup } from '@/lib/tracking-mobile'
import { isDtdcCourier } from '@/lib/dtdc/courier'
import { trackingOtpEnabled } from '@/lib/tracking-otp-config'
import { verifiedTrackingMobile } from '@/lib/tracking-otp'
import { prisma } from '@/lib/prisma'
import { applySecurityMiddleware } from '@/lib/security-middleware'

const characters = new Intl.Segmenter('en', { granularity: 'grapheme' })

// Keep the original name and its length out of every public tracking response.
function maskedMerchant(companyName: string | null) {
  const parts = Array.from(characters.segment(companyName?.trim() || ''), part => part.segment)
  if (parts.length < 2) return 'Merchant'
  return parts[0] + '••••' + (parts.length >= 4 ? parts[parts.length - 1] : '')
}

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
    if (trackingOtpEnabled() && !(await verifiedTrackingMobile(request, mobile))) {
      return NextResponse.json(
        { error: 'Verify your mobile number with WhatsApp to see your shipments.', code: 'OTP_REQUIRED' },
        { status: 401, headers: { 'Cache-Control': 'private, no-store' } },
      )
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

    // The tracking page asks for groups explicitly. Group by client ID even
    // when different merchants have the same masked display name.
    if (!identifier && body.view === 'orders') {
      const page = body.page ?? 1
      if (!Number.isSafeInteger(page) || page < 1 || page > 21474836)
        return NextResponse.json({ error: 'Invalid page.' }, { status: 400, headers })
      const rows = await prisma.orders.findMany({
        where: trackingPhoneMatch(mobile),
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        select: {
          ...summary,
          id: true,
          clientId: true,
          mobile: true,
          tracking_id: true,
          delhivery_waybill_number: true,
          clients: { select: { companyName: true } },
        },
        skip: (page - 1) * 100,
        take: 101,
      })
      if (!rows.length)
        return NextResponse.json(
          { error: 'No orders found. Check the mobile number.' },
          { status: 404, headers },
        )
      const groups = new Map<string, TrackingGroup>()
      for (const row of rows.slice(0, 100)) {
        const group: TrackingGroup = groups.get(row.clientId) ?? {
          clientName: maskedMerchant(row.clients.companyName),
          orders: [],
        }
        const delhivery = isDelhiveryCourier(row.courier_service)
        const awb = delhivery ? delhiveryWaybill(row) : row.tracking_id?.trim() || row.delhivery_waybill_number?.trim() || null
        const liveTracking = delhivery ? isSingleWaybill(awb) : isDtdcCourier(row.courier_service) && row.tracking_id?.trim()
        group.orders.push({
          ...(liveTracking ? { id: row.id } : {}),
          courier_service: row.courier_service,
          created_at: row.created_at.toISOString(),
          tracking_status: row.tracking_status,
          tracking_id: awb,
          search_type: trackingMobile(row.mobile) === mobile ? 'customer' : 'reseller',
        })
        groups.set(row.clientId, group)
      }
      return NextResponse.json(
        { success: true, data: { ordersByClient: [...groups.values()], more: rows.length > 100 } },
        { headers },
      )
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
