import { NextRequest, NextResponse } from 'next/server'
import { delhiveryWaybill, isDelhiveryCourier, isSingleWaybill } from '@/lib/delhivery/courier'
import { trackDelhiveryOrder } from '../tracking/delhivery/carrier.server'
import { isDtdcCourier } from '@/lib/dtdc/courier'
import { trackDtdcOrder } from '@/lib/dtdc/order-tracking'
import { prisma } from '@/lib/prisma'
import { trackingPhoneMatch } from '@/lib/tracking-mobile'
import { staffTrackingRequest, headers } from './request'

export async function liveTracking(request: NextRequest, carrier: 'delhivery' | 'dtdc') {
  const access = await staffTrackingRequest(request)
  if ('response' in access) return access.response
  const { clientId, mobile, body } = access
  const { orderId, awb } = body
  const delhivery = carrier === 'delhivery'
  if (typeof orderId !== 'number' || !Number.isSafeInteger(orderId) || orderId < 1 || orderId > 2147483647 ||
      typeof awb !== 'string' || !awb.trim() || (delhivery && !isSingleWaybill(awb))) {
    return NextResponse.json({ success: false }, { status: 400, headers })
  }

  try {
    // The ID, mobile, courier and waybill must match a single order in this client.
    const order = await prisma.orders.findUnique({
      where: { id: orderId, clientId, ...trackingPhoneMatch(mobile) },
      select: { clientId: true, pickup_location: true, courier_service: true, tracking_id: true, delhivery_waybill_number: true }
    })
    if (!order) return NextResponse.json({ success: false }, { status: 404, headers })
    const matches = delhivery
      ? isDelhiveryCourier(order.courier_service) && delhiveryWaybill(order) === awb
      : isDtdcCourier(order.courier_service) && order.tracking_id?.trim() === awb
    if (!matches) {
      return NextResponse.json({ success: false }, { status: 404, headers })
    }

    const result = delhivery
      ? (await trackDelhiveryOrder(order.clientId, order.pickup_location, awb)).data
      : await trackDtdcOrder(orderId, order.clientId, order.pickup_location, awb)
    if (!result) return NextResponse.json({ success: false, fallback: true }, { headers })
    // Exclude free-form carrier remarks, recipient details and internal account information.
    const data = {
      waybill: result.waybill,
      current_status: result.current_status,
      current_location: result.current_location,
      origin: result.origin,
      destination: result.destination,
      pickup_date: result.pickup_date,
      expected_delivery_date: result.expected_delivery_date,
      delivered_date: result.delivered_date,
      tracking_events: result.tracking_events.map(({ status, location, timestamp }) => ({
        status, location, timestamp
      }))
    }
    return NextResponse.json({ success: true, data }, { headers })
  } catch {
    // The same public fallback applies to missing credentials and carrier errors.
    return NextResponse.json({ success: false, fallback: true }, { headers })
  }
}
