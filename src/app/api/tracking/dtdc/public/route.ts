import { NextRequest, NextResponse } from 'next/server'
import { isDtdcCourier } from '@/lib/dtdc/courier'
import { trackDtdcOrder } from '@/lib/dtdc/order-tracking'
import { prisma } from '@/lib/prisma'
import { applySecurityMiddleware } from '@/lib/security-middleware'
import { trackingMobile, trackingPhoneMatch } from '@/lib/tracking-mobile'
import { publicTrackingAccess } from '../../access'

const headers = { 'Cache-Control': 'private, no-store' }

export async function POST(request: NextRequest) {
  // The public page calls its own origin, including on custom merchant domains.
  const blocked = await applySecurityMiddleware(request, new NextResponse(), {
    rateLimit: 'api', cors: request.headers.get('sec-fetch-site') !== 'same-origin'
  })
  if (blocked) return blocked

  const body = await request.json().catch(() => null)
  const { orderId, awb } = body ?? {}
  const mobile = trackingMobile(body?.mobile)
  if (!Number.isSafeInteger(orderId) || orderId < 1 || !mobile || typeof awb !== 'string' || !awb.trim()) {
    return NextResponse.json({ success: false }, { status: 400, headers })
  }

  try {
    const access = await publicTrackingAccess(request, mobile, body.trackingCode)
    if (!access) {
      return NextResponse.json({ success: false, code: 'OTP_REQUIRED' }, { status: 401, headers })
    }
    // Match the public mobile search, including reseller orders. Never let a
    // caller choose an account or submit an arbitrary AWB to the carrier.
    const order = await prisma.orders.findUnique({
      where: {
        id: orderId,
        ...trackingPhoneMatch(mobile),
        ...(access !== 'public' && { clientId: access.clientId, clients: { isActive: true } }),
      },
      select: { clientId: true, pickup_location: true, courier_service: true, tracking_id: true }
    })
    const storedAwb = order?.tracking_id?.trim()
    if (!order || !isDtdcCourier(order.courier_service) || !storedAwb || storedAwb !== awb) {
      return NextResponse.json({ success: false }, { status: 404, headers })
    }

    const result = await trackDtdcOrder(orderId, order.clientId, order.pickup_location, storedAwb)
    // Exclude free-form carrier remarks, recipient details and internal account information.
    const data = {
      waybill: result.waybill,
      current_status: result.current_status,
      current_location: result.current_location,
      origin: result.origin,
      destination: result.destination,
      pickup_date: result.pickup_date,
      expected_delivery_date: result.expected_delivery_date,
      delivered_date: result.delivered_date,
      tracking_events: result.tracking_events.map(({ status, location, timestamp }) => ({
        status, location, timestamp
      }))
    }
    return NextResponse.json({ success: true, data }, { headers })
  } catch {
    // The same public fallback applies to missing credentials and carrier errors.
    return NextResponse.json({ success: false, fallback: true }, { headers })
  }
}
