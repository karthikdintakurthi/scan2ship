import { NextRequest, NextResponse } from 'next/server'
import type { orders } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { delhiveryService } from '@/lib/delhivery'
import { ShopifyApiService } from '@/lib/shopify-api'
import { WebhookService } from '@/lib/webhook-service'
import { applySecurityMiddleware } from '@/lib/security-middleware'
import { authorizeUser, UserRole, PermissionLevel } from '@/lib/auth-middleware'
import { orderAccessWhere } from '@/lib/order-access'

async function syncShopifyTracking(order: orders, waybill: string) {
  const linked = await prisma.shopify_orders.findFirst({
    where: { clientId: order.clientId, scan2shipOrderId: order.id },
    select: { id: true, shopifyOrderId: true, syncData: true }
  })
  if (!linked) return

  const data = linked.syncData
  const shop = data && typeof data === 'object' && !Array.isArray(data) ? data.shop : null
  const domain = shop && typeof shop === 'object' && !Array.isArray(shop) ? shop.domain : null
  const result = await ShopifyApiService.updateOrderWithTracking(
    order.clientId, linked.shopifyOrderId, waybill, order.courier_service,
    typeof domain === 'string' ? domain : undefined
  )

  const now = new Date()
  if (!result.success) {
    const error = result.error || 'Shopify tracking update failed'
    await prisma.orders.update({
      where: { id: order.id },
      data: {
        shopify_status: 'error', shopify_api_status: 'failed', shopify_api_error: error,
        last_shopify_attempt: now, updated_at: now
      }
    })
    throw new Error(error)
  }

  await prisma.orders.update({
    where: { id: order.id },
    data: {
      shopify_status: 'fulfilled', shopify_api_status: 'success', shopify_api_error: null,
      shopify_tracking_number: waybill, last_shopify_attempt: now, updated_at: now
    }
  })
  await prisma.shopify_orders.update({
    where: { id: linked.id },
    data: { status: 'fulfilled', updatedAt: now }
  })
}

function failure(error: string, status: number) {
  return NextResponse.json({ success: false, error }, { status })
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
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

    // Tracking updates can change the API status after a successful booking.
    const existing = order.delhivery_waybill_number || (order.delhivery_api_status === 'success' && order.tracking_id)
    if (existing) {
      return NextResponse.json({
        success: true, alreadyFulfilled: true, message: 'Waybill already assigned',
        orderId, trackingId: existing, waybillNumber: existing
      })
    }

    let waybill: string
    let reference: string
    try {
      const booking = await delhiveryService.createOrder(order)
      if (!booking.success) throw new Error(booking.error || 'Delhivery rejected the shipment')
      waybill = String(booking.waybill_number ?? '').trim()
      if (!waybill) throw new Error('Delhivery did not return a waybill number')
      reference = String(booking.order_id ?? '')
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to create Delhivery waybill'
      await prisma.orders.update({
        where,
        data: {
          delhivery_api_status: 'failed', delhivery_api_error: message,
          last_delhivery_attempt: new Date(), updated_at: new Date()
        }
      })
      return failure(message, 502)
    }

    const attemptedAt = new Date()
    try {
      await prisma.orders.update({
        where,
        data: {
          tracking_id: waybill,
          delhivery_waybill_number: waybill,
          delhivery_order_id: reference,
          delhivery_api_status: 'success',
          delhivery_api_error: null,
          tracking_status: 'manifested',
          last_delhivery_attempt: attemptedAt,
          updated_at: attemptedAt
        }
      })
    } catch (error) {
      console.error('[FULFILL_ORDER] Failed to save waybill', { orderId, waybill, error })
      return failure(`Delhivery issued waybill ${waybill}, but saving it could not be confirmed. Check the shipment before retrying.`, 500)
    }

    // Once saved, integration failures must never tell the operator to book again.
    const warnings: string[] = []
    try {
      await syncShopifyTracking(order, waybill)
    } catch (error) {
      console.error('[FULFILL_ORDER] Shopify sync failed', orderId, error)
      warnings.push('Shopify tracking sync could not be confirmed.')
    }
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
      lastDelhiveryAttempt: attemptedAt, warnings
    })
  } catch (error) {
    console.error('[FULFILL_ORDER] Error:', error)
    return failure('Could not process the order. Check its tracking information before retrying.', 500)
  }
}
