import { NextRequest, NextResponse } from 'next/server'
import { authorizeUser, PermissionLevel, UserRole } from '@/lib/auth-middleware'
import { applySecurityMiddleware } from '@/lib/security-middleware'
import { orderAccessWhere } from '@/lib/order-access'
import { prisma } from '@/lib/prisma'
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
      where: { ...await orderAccessWhere(id, auth.user), courier_service: 'dtdc_api' },
      select: { tracking_id: true, pickup_location: true }
    })
    if (!order?.tracking_id) return NextResponse.json({ error: 'DTDC order not found.' }, { status: 404 })
    const booking = await prisma.dtdc_bookings.findFirst({
      where: { orderId: id, awb: order.tracking_id, account: { clientId: auth.user.clientId, pickup: order.pickup_location } },
      select: { account: true }
    })
    if (!booking) return NextResponse.json({ error: 'DTDC booking not found.' }, { status: 404 })
    const data = await trackDtdc(booking.account, order.tracking_id)
    return NextResponse.json({ success: true, data }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    return NextResponse.json({
      error: error instanceof TrackingError ? error.message : 'Unable to retrieve tracking from DTDC. Please try again.'
    }, { status: 502 })
  }
}
