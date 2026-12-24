import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { delhiveryTrackingService } from '@/lib/delhivery-tracking'
import { authorizeUser, PermissionLevel, UserRole } from '@/lib/auth-middleware'
import { orderAccessScope } from '@/lib/order-access'

type RefreshResult = {
  orderId: number
  trackingId: string
  success: boolean
  oldStatus?: string
  newStatus?: string
  error?: string
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authorizeUser(request, {
      requiredRole: UserRole.CHILD_USER, requiredPermissions: [PermissionLevel.WRITE]
    })
    if (!auth.user) return auth.response
    const { orderIds } = await request.json().catch(() => null) ?? {}
    if (!Array.isArray(orderIds) || !orderIds.length || orderIds.length > 100 ||
        orderIds.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(orderIds).size !== orderIds.length) {
      return NextResponse.json({ error: 'Provide 1 to 100 unique order IDs.' }, { status: 400 })
    }

    const scope = await orderAccessScope(auth.user)
    const orders = await prisma.orders.findMany({
      where: { ...scope, id: { in: orderIds } },
      select: { id: true, courier_service: true, pickup_location: true, tracking_id: true, tracking_status: true }
    })
    if (orders.length !== orderIds.length) return NextResponse.json({ error: 'Order not found.' }, { status: 404 })
    const eligible = orders.filter(order => order.courier_service.toLowerCase() === 'delhivery' && order.tracking_id)
    if (!eligible.length) return NextResponse.json({ error: 'No Delhivery shipments to refresh.' }, { status: 404 })

    const pickups = await prisma.pickup_locations.findMany({
      where: { clientId: auth.user.clientId }, select: { value: true, delhiveryApiKey: true }
    })
    const groups = new Map<string, typeof eligible>()
    const results: RefreshResult[] = []
    for (const order of eligible) {
      const matches = pickups.filter(p => p.value.toLowerCase() === order.pickup_location.toLowerCase())
      const key = matches.length === 1 && matches[0].delhiveryApiKey?.trim()
      if (!key) {
        results.push({ orderId: order.id, trackingId: order.tracking_id!, success: false, error: 'Check pickup configuration.' })
        continue
      }
      const group = groups.get(key) ?? []
      group.push(order)
      groups.set(key, group)
    }

    for (const [key, group] of groups) {
      const numbers = group.map(order => order.tracking_id!)
      // The service batches requests. Carrier responses may be reordered, incomplete or duplicated.
      const responses = await delhiveryTrackingService.getBulkTrackingDetails(numbers, key).catch(() => [])
      for (const order of group) {
        const trackingId = order.tracking_id!
        const matches = responses.filter(r => r.success && String(r.data?.tracking_id) === trackingId)
        const data = matches.length === 1 ? matches[0].data : undefined
        const item = { orderId: order.id, trackingId }
        if (!data || numbers.indexOf(trackingId) !== numbers.lastIndexOf(trackingId)) {
          results.push({ ...item, success: false, error: 'No unique shipment match.' })
          continue
        }
        const newStatus = delhiveryTrackingService.mapStatusToInternal(data.current_status || data.status)
        const updated = await prisma.orders.updateMany({
          where: { ...scope, id: order.id, tracking_id: trackingId, pickup_location: order.pickup_location, courier_service: order.courier_service },
          data: { tracking_status: newStatus, delhivery_api_error: null, updated_at: new Date() }
        })
        results.push(updated.count
          ? { ...item, success: true, oldStatus: order.tracking_status || 'null', newStatus }
          : { ...item, success: false, error: 'Order changed. Refresh and try again.' })
      }
    }
    const totalUpdated = results.filter(r => r.success).length
    return NextResponse.json({
      success: true, message: `Manual refresh completed for ${results.length} orders`,
      stats: { totalProcessed: results.length, totalUpdated, totalErrors: results.length - totalUpdated, timestamp: new Date().toISOString() },
      results
    })
  } catch {
    return NextResponse.json({ error: 'Could not refresh order statuses.' }, { status: 500 })
  }
}
