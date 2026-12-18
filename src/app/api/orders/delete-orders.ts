import { NextRequest, NextResponse } from 'next/server'
import type { orders } from '@prisma/client'
import { authorizeUser, PermissionLevel, UserRole } from '@/lib/auth-middleware'
import { applySecurityMiddleware, securityHeaders } from '@/lib/security-middleware'
import { orderAccessScope } from '@/lib/order-access'
import { prisma } from '@/lib/prisma'
import { getCatalogApiKey } from '@/lib/cross-app-auth'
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

// Only the request that actually deleted the row may restore catalog inventory.
async function restoreInventory(order: Pick<orders, 'id' | 'clientId' | 'products'>) {
  if (!order.products) return null
  try {
    const products = typeof order.products === 'string' ? JSON.parse(order.products) : order.products
    if (!Array.isArray(products)) return null
    const items = products.map(item => ({
      sku: item.product?.sku || item.sku, quantity: item.quantity || 1
    })).filter(item => item.sku)
    if (!items.length) return null
    const auth = await getCatalogApiKey(order.clientId)
    if (!auth) return null
    const client = await prisma.clients.findUnique({
      where: { id: order.clientId }, select: { slug: true, companyName: true, name: true }
    })
    if (!client) return null
    const slug = client.slug || (client.companyName || client.name || 'default-client').toLowerCase()
      .replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '')
    if (!slug) return null
    const url = process.env.CATALOG_APP_URL || 'http://localhost:3000'
    const response = await fetch(url + '/api/public/inventory/restore?client=' + encodeURIComponent(slug), {
      method: 'POST',
      headers: {
        'X-API-Key': auth.catalogApiKey, 'X-Client-ID': auth.catalogClientId, 'Content-Type': 'application/json'
      },
      body: JSON.stringify({ orderId: 'scan2ship_order_' + order.id, items, reason: 'order_deletion', webhookId: null })
    })
    const result = await response.json()
    return response.ok
      ? { success: true, restoredItems: result.data?.summary?.totalRestored }
      : { success: false, error: result.error || 'Inventory restoration failed.' }
  } catch {
    return { success: false, error: 'Inventory restoration failed.' }
  }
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
    const inventoryRestorations = []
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
        const { products, clientId, ...deleted } = await prisma.orders.delete({
          where: { ...scope, ...order },
          select: { id: true, clientId: true, name: true, mobile: true, tracking_id: true, products: true }
        })
        deletedOrders.push(deleted)
        const restored = await restoreInventory({ id: orderId, clientId, products })
        if (restored) inventoryRestorations.push({ orderId, ...restored })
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
      deletedOrders, deletedCount: deletedOrders.length, delhiveryCancellations, dtdcCancellations, inventoryRestorations,
      ...(singleId ? {
        delhiveryCancellation: delhiveryCancellations[0] ?? null, dtdcCancellation: dtdcCancellations[0] ?? null,
        inventoryRestoration: inventoryRestorations[0] ?? null
      } : {})
    }, { status: failures.length ? 409 : 200 })
  } catch {
    return NextResponse.json({ error: 'Could not verify deletion. Refresh and check the orders before retrying.' }, { status: 500 })
  }
}
