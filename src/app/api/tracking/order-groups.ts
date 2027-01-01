import { NextResponse } from 'next/server'
import { delhiveryWaybill, isDelhiveryCourier, isSingleWaybill } from '@/lib/delhivery/courier'
import { isDtdcCourier } from '@/lib/dtdc/courier'
import { publicCourierName, type TrackingClient } from '@/lib/tracking-client'
import { prisma } from '@/lib/prisma'
import { trackingMobile, trackingPhoneMatch, type TrackingGroup } from '@/lib/tracking-mobile'

const characters = new Intl.Segmenter('en', { granularity: 'grapheme' })

// Keep the original name and its length out of every public tracking response.
export function maskedMerchant(companyName: string | null) {
  const parts = Array.from(characters.segment(companyName?.trim() || ''), part => part.segment)
  if (parts.length < 2) return 'Merchant'
  return parts[0] + '••••' + (parts.length >= 4 ? parts[parts.length - 1] : '')
}

// The caller validates the mobile and applies its route's access policy.
// Group by client ID even when different merchants have identical masks.
export async function trackingOrderGroups(
  mobile: string,
  page: unknown,
  scope: 'public' | TrackingClient | { clientId: string },
) {
  const headers = { 'Cache-Control': 'private, no-store' }
  if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > 21474836)
    return NextResponse.json({ error: 'Invalid page.' }, { status: 400, headers })
  const singleClientLink = scope !== 'public' && 'code' in scope
  const rows = await prisma.orders.findMany({
    where: {
      ...trackingPhoneMatch(mobile),
      ...(scope !== 'public' && { clientId: scope.clientId }),
      ...(singleClientLink && { clients: { isActive: true } }),
    },
    orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    select: {
      courier_service: true,
      tracking_status: true,
      created_at: true,
      id: true,
      clientId: true,
      mobile: true,
      tracking_id: true,
      delhivery_waybill_number: true,
      clients: singleClientLink ? false : { select: { companyName: true } },
    },
    skip: (page - 1) * 100,
    take: 101,
  })
  if (!rows.length)
    return NextResponse.json(
      { error: 'No orders found. Check the mobile number.' },
      { status: 404, headers },
    )
  const groups = new Map<string, TrackingGroup>()
  for (const row of rows.slice(0, 100)) {
    const group: TrackingGroup = groups.get(row.clientId) ?? {
      clientName: singleClientLink ? '' : maskedMerchant(row.clients.companyName),
      orders: [],
    }
    const delhivery = isDelhiveryCourier(row.courier_service)
    const awb = delhivery ? delhiveryWaybill(row) : row.tracking_id?.trim() || row.delhivery_waybill_number?.trim() || null
    const liveTracking = delhivery ? isSingleWaybill(awb) : isDtdcCourier(row.courier_service) && row.tracking_id?.trim()
    group.orders.push({
      ...(liveTracking ? { id: row.id } : {}),
      courier_service: singleClientLink ? publicCourierName(row.courier_service) ?? 'Shipment' : row.courier_service,
      created_at: row.created_at.toISOString(),
      tracking_status: row.tracking_status,
      tracking_id: awb,
      search_type: trackingMobile(row.mobile) === mobile ? 'customer' : 'reseller',
    })
    groups.set(row.clientId, group)
  }
  const results = [...groups.values()]
  const data = singleClientLink ? { orders: results[0].orders } : { ordersByClient: results }
  return NextResponse.json({ success: true, data: { ...data, more: rows.length > 100 } }, { headers })
}
