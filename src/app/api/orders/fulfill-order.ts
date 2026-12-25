import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { bookDelhivery, delhiveryFields } from '@/lib/shipment-booking'
import { BookingError } from '@/lib/booking-error'
import { WebhookService } from '@/lib/webhook-service'
import { applySecurityMiddleware } from '@/lib/security-middleware'
import { authorizeUser, UserRole, PermissionLevel } from '@/lib/auth-middleware'
import { orderAccessWhere } from '@/lib/order-access'

function failure(error: string, status: number) {
  return NextResponse.json({ success: false, error }, { status })
}

export async function fulfillOrder(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
  retry: boolean
) {
  try {
    const blocked = await applySecurityMiddleware(request, new NextResponse(), { rateLimit: 'api' })
    if (blocked) return blocked
    const auth = await authorizeUser(request, {
      requiredRole: UserRole.CHILD_USER,
      requiredPermissions: [PermissionLevel.WRITE],
      requireActiveUser: true,
      requireActiveClient: true
    })
    if (!auth.user) return auth.response

    const orderId = Number((await params).id)
    if (!Number.isSafeInteger(orderId) || orderId <= 0) return failure('Invalid order ID', 400)
    const where = await orderAccessWhere(orderId, auth.user)
    const order = await prisma.orders.findUnique({ where })
    if (!order) return failure('Order not found', 404)
    if (order.courier_service.toLowerCase() !== 'delhivery') {
      return failure('Only Delhivery orders can be fulfilled here.', 409)
    }

    const existing = order.delhivery_waybill_number?.trim() || order.tracking_id?.trim()
    if (existing) {
      return NextResponse.json({
        success: true, alreadyFulfilled: true, message: 'Waybill already assigned',
        orderId, trackingId: existing, waybillNumber: existing, waybill: existing, order_id: order.delhivery_order_id
      })
    }
    if (order.delhivery_api_status === 'booking' || order.delhivery_api_status === 'unconfirmed' ||
        /unconfirmed|timed? ?out|fetch failed/i.test(order.delhivery_api_error || '')) {
      return failure('A booking is pending verification. Check Delhivery before taking further action.', 409)
    }
    if (order.delhivery_api_status === 'success' || order.delhivery_api_status === 'shipped' ||
        (retry && order.delhivery_retry_count >= 3)) {
      return failure('Order is not eligible for another Delhivery booking.', 409)
    }

    // Both routes claim the same authorized snapshot before any carrier request.
    const attemptedAt = new Date()
    const claim = await prisma.orders.updateMany({
      where: {
        ...where, updated_at: order.updated_at, courier_service: order.courier_service,
        delhivery_api_status: order.delhivery_api_status, tracking_id: order.tracking_id,
        delhivery_waybill_number: order.delhivery_waybill_number
      },
      data: {
        delhivery_api_status: 'booking', last_delhivery_attempt: attemptedAt, updated_at: attemptedAt,
        ...(retry && { delhivery_retry_count: { increment: 1 } })
      }
    })
    if (!claim.count) return failure('Another request changed this order. Refresh to check its waybill.', 409)
    const claimed = { ...where, delhivery_api_status: 'booking', last_delhivery_attempt: attemptedAt }
    let booking
    try {
      booking = await bookDelhivery(order)
    } catch (error) {
      const rejected = error instanceof BookingError
      const message = rejected ? error.message : 'Delhivery booking unconfirmed. Do not rebook. Check the courier dashboard.'
      await prisma.orders.update({
        where: claimed,
        data: {
          delhivery_api_status: rejected ? 'failed' : 'unconfirmed', delhivery_api_error: message,
          updated_at: new Date()
        }
      })
      return failure(message, rejected ? error.status : 409)
    }
    const { awb: waybill, carrierOrderId: reference } = booking
    try {
      await prisma.orders.update({
        where: claimed,
        data: { ...delhiveryFields(waybill, reference), last_delhivery_attempt: attemptedAt, updated_at: new Date() }
      })
    } catch {
      return failure(`Delhivery issued waybill ${waybill}, but saving could not be confirmed. Do not rebook.`, 500)
    }

    // Once saved, integration failures must never tell the operator to book again.
    const warnings: string[] = []
    try {
      await WebhookService.triggerWebhooks('order.fulfilled', {
        order: { id: orderId, trackingId: waybill, referenceNumber: order.reference_number },
        client: { id: order.clientId },
        source: 'manual_fulfillment',
        tracking: {
          number: waybill, company: order.courier_service,
          url: `https://www.delhivery.com/track/package/${waybill}`
        }
      }, order.clientId, orderId)
    } catch (error) {
      console.error('[FULFILL_ORDER] Webhook dispatch failed', orderId, error)
      warnings.push('Fulfillment webhook dispatch failed.')
    }

    return NextResponse.json({
      success: true, message: 'Order fulfilled successfully', orderId,
      trackingId: waybill, waybillNumber: waybill, delhiveryOrderId: reference,
      lastDelhiveryAttempt: attemptedAt, warnings, waybill, order_id: reference
    })
  } catch (error) {
    console.error('[FULFILL_ORDER] Error:', error)
    return failure('Could not process the order. Check its tracking information before retrying.', 500)
  }
}
