import { NextRequest, NextResponse } from 'next/server'
import { authorizeUser, PermissionLevel, UserRole } from '@/lib/auth-middleware'
import { applySecurityMiddleware } from '@/lib/security-middleware'
import { orderAccessWhere } from '@/lib/order-access'
import { prisma } from '@/lib/prisma'
import { isDtdcCourier } from '@/lib/dtdc/courier'
import { trackDtdc, TrackingError } from '@/lib/dtdc/tracking'

export async function GET(request: NextRequest) {
  const blocked = await applySecurityMiddleware(request, new NextResponse(), {
    rateLimit: 'api', cors: true, securityHeaders: true
  })
  if (blocked) return blocked
  const auth = await authorizeUser(request, {
    requiredRole: UserRole.CHILD_USER, requiredPermissions: [PermissionLevel.READ]
  })
  if (!auth.user) return auth.response
  const id = Number(request.nextUrl.searchParams.get('orderId'))
  if (!Number.isSafeInteger(id) || id < 1) {
    return NextResponse.json({ error: 'Invalid order ID.' }, { status: 400 })
  }
  try {
    const order = await prisma.orders.findUnique({
      where: await orderAccessWhere(id, auth.user),
      select: { courier_service: true, tracking_id: true, pickup_location: true }
    })
    const awb = order?.tracking_id?.trim()
    if (!order || !isDtdcCourier(order.courier_service) || !awb) {
      return NextResponse.json({ error: 'DTDC order with a tracking number not found.' }, { status: 404 })
    }

    // A linked booking keeps its original environment even when new bookings switch.
    // Manual slips have no booking, so resolve the active account for this pickup.
    const clientId = auth.user.clientId
    const pickup = order.pickup_location
    const booking = await prisma.dtdc_bookings.findUnique({
      where: { orderId: id, account: { clientId } },
      select: { awb: true, account: true }
    })
    if (booking && (booking.awb !== awb || booking.account.pickup !== pickup)) {
      return NextResponse.json({ error: 'The tracking number or pickup differs from the DTDC booking.' }, { status: 409 })
    }
    const account = booking?.account ?? await prisma.dtdc_accounts.findFirst({
      where: { clientId, pickup, enabled: true }
    })
    if (!account) {
      return NextResponse.json({ error: 'Ask a super admin to enable DTDC tracking for this pickup location.' }, { status: 422 })
    }
    const data = await trackDtdc(account, awb)
    return NextResponse.json({ success: true, data }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    return NextResponse.json({
      error: error instanceof TrackingError ? error.message : 'Unable to retrieve tracking from DTDC. Please try again.'
    }, { status: error instanceof TrackingError ? error.status : 502 })
  }
}
