import { NextRequest, NextResponse } from 'next/server'
import { applySecurityMiddleware } from '@/lib/security-middleware'
import { publicCourierName, shipmentByAwb } from '@/lib/tracking-client'
import { trackDtdcOrder } from '@/lib/dtdc/order-tracking'
import { trackDelhiveryOrder } from '../delhivery/carrier.server'

const json = (body: object, status = 200) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })

// This view does not require a verified phone. Do not echo free-form scan
// text, custom courier names, addresses, locations or carrier instructions.
const statuses = [
  'Pending', 'Manifested', 'Not picked', 'Pickup pending', 'Booked', 'Shipment booked',
  'Picked up', 'Pickup completed', 'Pickup failed', 'In transit', 'Received', 'Dispatched',
  'Arrived', 'Shipped', 'Processed', 'Reached destination', 'Received at facility',
  'Out for delivery', 'Delivery attempted', 'Undelivered', 'Not delivered', 'Delivered',
  'Delivery failed', 'Failed', 'Delayed', 'On hold', 'Exception', 'Lost', 'Damaged',
  'Returned', 'Returning', 'RTO', 'Return to origin', 'RTO in transit', 'RTO delivered',
  'Cancelled', 'Canceled', 'Pending pickup', 'In warehouse',
]
function status(value: string | null) {
  const key = typeof value === 'string' ? value.trim().replaceAll('_', ' ').toLowerCase() : ''
  return statuses.find(label => label.toLowerCase() === key)
}

function date(value?: string | null) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d(?:[ T][\d:.+Z-]+)?$/.test(value)) return null
  const local = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(value)
  const time = Date.parse(local ? value.replace(' ', 'T') + '+05:30' : value)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

export async function POST(request: NextRequest) {
  try {
    const blocked = await applySecurityMiddleware(request, new NextResponse(), { rateLimit: 'api' })
    if (blocked) return blocked
    const { trackingCode, awb } = await request.json().catch(() => null) ?? {}
    const order = await shipmentByAwb(trackingCode, awb)
    if (!order) return json({ error: 'Shipment unavailable. Check your tracking link.' }, 404)

    const { id, clientId, pickup_location: pickup, courier_service: service } = order
    const courier = publicCourierName(service)
    const summary = { awb, courier, status: status(order.tracking_status) ?? 'Awaiting updates' }
    try {
      const result = courier === 'Delhivery'
        ? (await trackDelhiveryOrder(clientId, pickup, awb)).data
        : courier === 'DTDC' ? await trackDtdcOrder(id, clientId, pickup, awb) : null
      if (result && result.waybill === awb) {
        return json({
          ...summary,
          status: status(result.current_status) ?? summary.status,
          expected: date(result.expected_delivery_date),
          delivered: date(result.delivered_date),
          pickup: date(result.pickup_date),
          events: result.tracking_events.map(event => ({
            status: status(event.status) ?? 'Shipment scanned', timestamp: date(event.timestamp),
          })),
        })
      }
    } catch {
      // A carrier outage should still leave the latest stored status available.
    }
    return json({ ...summary, events: [], stored: true })
  } catch {
    return json({ error: 'Tracking is temporarily unavailable.' }, 503)
  }
}
