import { NextRequest, NextResponse } from 'next/server'
import type { orders } from '@prisma/client'
import { authorizeUser, PermissionLevel, UserRole } from '@/lib/auth-middleware'
import { applySecurityMiddleware, securityHeaders } from '@/lib/security-middleware'
import { orderAccessScope } from '@/lib/order-access'
import { prisma } from '@/lib/prisma'
import { delhiveryService } from '@/lib/delhivery'
import { cancelDtdc } from '@/lib/dtdc/cancel'
import { isDtdcCourier } from '@/lib/dtdc/courier'
import type { CancellationResult } from '@/lib/carrier-cancellation'

const shipmentFields = {
  id: true, clientId: true, courier_service: true, tracking_id: true,
  delhivery_waybill_number: true, pickup_location: true
} as const

type Shipment = Pick<orders, keyof typeof shipmentFields>
type CancellationSummary = { orderId: number; waybill: string | null; success: boolean; message: string }

async function cancelShipment(order: Shipment): Promise<CancellationResult | null> {
  const { id, clientId, pickup_location: pickup } = order
  const courier = order.courier_service.trim().toLowerCase()
  const tracking = order.tracking_id?.trim()
  const waybill = order.delhivery_waybill_number?.trim()
  if (waybill && (courier !== 'delhivery' || (tracking && tracking !== waybill))) {
    return { success: false, error: 'The stored Delhivery waybill conflicts with the order. Check the shipment first.' }
  }
  if (courier === 'delhivery') {
    const awb = waybill || tracking
    if (!awb) return { success: false, error: 'No Delhivery waybill is available to confirm cancellation.' }
    return delhiveryService.cancelOrder(awb, pickup, clientId)
  }
  if (isDtdcCourier(courier)) {
    if (!tracking) return { success: false, error: 'No DTDC tracking number is available to confirm cancellation.' }
    return cancelDtdc(id, clientId, pickup, tracking, courier === 'dtdc_api')
  }
  return null
}

function parseId(value: unknown) {
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) value = Number(value)
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2147483647 ? value : 0
}

export async function deleteOrders(request: NextRequest, singleId?: string) {
  try {
    const blocked = await applySecurityMiddleware(request, new NextResponse(), {
      rateLimit: 'api', cors: true, securityHeaders: true
    })
    if (blocked) {
      securityHeaders(blocked)
      return blocked
    }
    const auth = await authorizeUser(request, {
      requiredRole: UserRole.CHILD_USER, requiredPermissions: [PermissionLevel.DELETE],
      requireActiveUser: true, requireActiveClient: true
    })
    if (!auth.user) {
      securityHeaders(auth.response)
      return auth.response
    }
    const raw = singleId === undefined ? (await request.json().catch(() => null))?.orderIds : [singleId]
    const ids = Array.isArray(raw) ? raw.map(parseId) : []
    if (!ids.length || ids.includes(0) || new Set(ids).size !== ids.length) {
      return NextResponse.json({ error: 'Provide unique positive order IDs.' }, { status: 400 })
    }

    // Check the entire selection before any irreversible carrier request.
    const scope = await orderAccessScope(auth.user)
    const selected = await prisma.orders.findMany({
      where: { ...scope, id: { in: ids } }, select: shipmentFields
    })
    if (selected.length !== ids.length) {
      return NextResponse.json({ error: 'Order not found or you do not have permission to delete it.' }, { status: 404 })
    }

    const deletedOrders = []
    const failures = []
    const delhiveryCancellations: CancellationSummary[] = []
    const dtdcCancellations: CancellationSummary[] = []
    for (const order of selected) {
      const orderId = order.id
      let cancellation: CancellationResult | null
      try {
        cancellation = await cancelShipment(order)
      } catch {
        cancellation = { success: false, error: 'Cancellation could not be confirmed. Check with the carrier before retrying.' }
      }
      if (cancellation) {
        const results = isDtdcCourier(order.courier_service) ? dtdcCancellations : delhiveryCancellations
        results.push({ orderId, waybill: order.tracking_id || order.delhivery_waybill_number,
          success: cancellation.success, message: cancellation.success ? cancellation.message : cancellation.error })
        if (!cancellation.success) {
          failures.push({ orderId, error: cancellation.error })
          continue
        }
      }
      try {
        // Do not delete a different shipment if someone edited the order during the API call.
        const deleted = await prisma.orders.delete({
          where: { ...scope, ...order },
          select: { id: true, name: true, mobile: true, tracking_id: true }
        })
        deletedOrders.push(deleted)
      } catch {
        failures.push({ orderId, error: cancellation
          ? 'The carrier confirmed cancellation, but local deletion failed. Refresh and check the order.'
          : 'Local deletion failed. Refresh and check the order.' })
      }
    }

    const error = failures.map(f => 'Order #' + f.orderId + ' — ' + f.error).join('\n')
    return NextResponse.json({
      success: !failures.length, error: error || undefined, failures,
      message: singleId && !failures.length ? 'Order deleted successfully' : 'Deleted ' + deletedOrders.length + ' orders.',
      deletedOrders, deletedCount: deletedOrders.length, delhiveryCancellations, dtdcCancellations,
      ...(singleId ? {
        delhiveryCancellation: delhiveryCancellations[0] ?? null, dtdcCancellation: dtdcCancellations[0] ?? null
      } : {})
    }, { status: failures.length ? 409 : 200 })
  } catch {
    return NextResponse.json({ error: 'Could not verify deletion. Refresh and check the orders before retrying.' }, { status: 500 })
  }
}
