import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authorizeUser, PermissionLevel, UserRole } from '@/lib/auth-middleware'
import { applySecurityMiddleware } from '@/lib/security-middleware'
import { orderAccessWhere } from '@/lib/order-access'
import { getDelhiveryApiKey } from '@/lib/pickup-location-config'

export async function POST(request: NextRequest) {
  try {
    const blocked = await applySecurityMiddleware(request, new NextResponse(), { rateLimit: 'api' })
    if (blocked) return blocked
    const auth = await authorizeUser(request, {
      requiredRole: UserRole.CHILD_USER, requiredPermissions: [PermissionLevel.WRITE]
    })
    if (!auth.user) return auth.response
    const body = await request.json().catch(() => null)
    if (!Number.isSafeInteger(body?.orderId) || typeof body.waybill !== 'string' || !body.waybill.trim()) {
      return NextResponse.json({ error: 'Order ID and waybill are required.' }, { status: 400 })
    }
    const order = await prisma.orders.findUnique({
      where: await orderAccessWhere(body.orderId, auth.user),
      select: { clientId: true, courier_service: true, pickup_location: true, delhivery_waybill_number: true }
    })
    if (!order || order.courier_service.toLowerCase() !== 'delhivery' || order.delhivery_waybill_number !== body.waybill) {
      return NextResponse.json({ error: 'Delhivery shipment not found.' }, { status: 404 })
    }
    const key = await getDelhiveryApiKey(order.pickup_location, order.clientId)
    if (!key) return NextResponse.json({ error: 'Configure Delhivery for this pickup.' }, { status: 400 })
    const { pt, cod, weight, name, phone, address, city, state, pincode, country } = body
    const response = await fetch('https://track.delhivery.com/api/p/edit', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Token ' + key, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ waybill: order.delhivery_waybill_number, pt, cod, weight, name, phone, address, city, state, pincode, country })
    })
    const result = await response.json().catch(() => null)
    if (!response.ok || !result || result.success === false || result.status === false || result.error) {
      return NextResponse.json({ success: false, error: response.status === 401
        ? 'Delhivery authentication failed. Check the pickup configuration.'
        : 'Delhivery did not confirm the update.' }, { status: response.status === 401 ? 401 : 502 })
    }
    return NextResponse.json({ success: true, message: 'Order updated successfully in Delhivery' })
  } catch {
    return NextResponse.json({ success: false, error: 'Could not confirm the Delhivery update.' }, { status: 502 })
  }
}
