import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { delhiveryService } from '@/lib/delhivery'
import { applySecurityMiddleware } from '@/lib/security-middleware'
import { authorizeUser, UserRole, PermissionLevel } from '@/lib/auth-middleware'
import { orderAccessWhere } from '@/lib/order-access'

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const blocked = await applySecurityMiddleware(request, new NextResponse(), { rateLimit: 'api' })
    if (blocked) return blocked
    const auth = await authorizeUser(request, {
      requiredRole: UserRole.CHILD_USER, requiredPermissions: [PermissionLevel.WRITE]
    })
    if (!auth.user) return auth.response
    const id = Number((await params).id)
    if (!Number.isSafeInteger(id) || id <= 0) return NextResponse.json({ error: 'Invalid order ID' }, { status: 400 })
    const where = await orderAccessWhere(id, auth.user)
    const order = await prisma.orders.findUnique({ where })
    if (!order) return NextResponse.json({ error: 'Order not found' }, { status: 404 })
    if (order.courier_service.toLowerCase() !== 'delhivery' || order.delhivery_waybill_number ||
        order.delhivery_api_status === 'success' || order.delhivery_retry_count >= 3) {
      return NextResponse.json({ error: 'Order is not eligible for a Delhivery retry.' }, { status: 409 })
    }
    const attempt = { delhivery_retry_count: { increment: 1 }, last_delhivery_attempt: new Date(), updated_at: new Date() }
    const unchanged = { ...where, delhivery_waybill_number: order.delhivery_waybill_number, delhivery_retry_count: order.delhivery_retry_count }
    let booking
    try {
      booking = await delhiveryService.createOrder(order)
      if (!booking.success || !booking.waybill_number) throw new Error('Missing waybill')
    } catch {
      await prisma.orders.update({
        where: unchanged, data: { ...attempt, delhivery_api_status: 'failed', delhivery_api_error: 'Delhivery retry unconfirmed' }
      })
      return NextResponse.json({ error: 'Check Delhivery before retrying.', retry_count: order.delhivery_retry_count + 1 }, { status: 502 })
    }
    await prisma.orders.update({
      where: unchanged, data: {
        ...attempt, delhivery_waybill_number: booking.waybill_number, tracking_id: booking.waybill_number,
        delhivery_order_id: booking.order_id, delhivery_api_status: 'success', delhivery_api_error: null, tracking_status: 'manifested'
      }
    })
    return NextResponse.json({ message: 'Delhivery order created successfully', waybill: booking.waybill_number, order_id: booking.order_id })
  } catch {
    return NextResponse.json({ error: 'Could not confirm the retry. Check the shipment before retrying.' }, { status: 500 })
  }
}
