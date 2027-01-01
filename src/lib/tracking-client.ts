import { isTrackingAwb, isTrackingCode } from './tracking-mobile'
import { isDtdcCourier } from './dtdc/courier'
import { delhiveryWaybill, isDelhiveryCourier } from './delhivery/courier'
import { prisma } from '@/lib/prisma'

export type TrackingClient = { clientId: string; code: string }

// Only an omitted code selects the original general-purpose tracking route.
// Invalid, unknown and inactive links must never widen a lookup.
export async function resolveTrackingClient(value: unknown): Promise<TrackingClient | null | undefined> {
  if (value === undefined) return undefined
  if (!isTrackingCode(value)) return null
  const client = await prisma.clients.findUnique({
    where: { trackingCode: Number(value), isActive: true },
    select: { id: true },
  })
  return client ? { clientId: client.id, code: value } : null
}

// Never display a custom courier code that may contain the client's name.
export function publicCourierName(service: string) {
  if (isDelhiveryCourier(service)) return 'Delhivery'
  if (isDtdcCourier(service)) return 'DTDC'
  if (/^(india[ _-]?post|speed[ _-]?post)$/i.test(service)) return 'India Post'
  return null
}

// A notification link is public. Only a unique, current waybill on this
// active client can be used. Never search order references or phone numbers.
export async function shipmentByAwb(code: unknown, awb: unknown) {
  if (!isTrackingCode(code) || !isTrackingAwb(awb)) return null
  const matches = await prisma.orders.findMany({
    where: {
      clients: { trackingCode: Number(code), isActive: true },
      OR: [{ tracking_id: awb }, { delhivery_waybill_number: awb }],
    },
    select: {
      id: true, clientId: true, courier_service: true, pickup_location: true,
      tracking_id: true, delhivery_waybill_number: true, tracking_status: true,
    },
    take: 2,
  })
  if (matches.length !== 1) return null
  const order = matches[0]
  const current = isDelhiveryCourier(order.courier_service)
    ? delhiveryWaybill(order)
    : order.tracking_id?.trim() || order.delhivery_waybill_number?.trim()
  return current === awb ? order : null
}
