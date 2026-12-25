import type { whatsapp_messages as Message } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { createClientOrder } from '@/lib/order-creation'
import { shipmentRequestKey } from '@/lib/shipment-booking'
import { delhiveryService } from '@/lib/delhivery'
import { BookingError } from '@/lib/booking-error'
import { open, reply, type Envelope } from './meta'
import { finish } from './conversation'
import { clean, missing, type Fields } from './fields'
import type { Context } from './context'

export async function book(m: Message, c: Context) {
  const { clientId, userId } = c.s
  const input = open<Envelope>(m.payload)
  const r = await prisma.whatsapp_order_requests.findFirstOrThrow({
    where: { id: m.requestId!, senderId: m.senderId, clientId, status: 'BOOKING', version: input.version },
  })
  const d = open<Fields>(r.details)
  const pickup = c.options.pickup.find((p) => p.id === d.pickup)
  const key = 'whatsapp:' + r.id
  const requestKey = shipmentRequestKey(clientId, userId, key)
  const lookup = () => prisma.shipment_bookings.findUnique({ where: { requestKey, clientId } })
  const settle = (status: string, text: string, orderId?: number) =>
    prisma.$transaction(async (tx) => {
      await tx.whatsapp_order_requests.update({
        where: { id: r.id, version: r.version },
        data: { status, orderId, version: { increment: 1 } },
      })
      await finish(tx, m, r.id)
      await reply(tx, m.senderId, m.key, { text: r.id + ' · ' + text, version: r.version + 1 }, r.id)
    })
  const success = (id: number, awb: string | null | undefined) =>
    settle(
      'COMPLETED',
      'Order #' +
        id +
        ' created. ' +
        (awb ? 'AWB ' + awb + '. Waybill ready in View Orders.' : 'Tracking pending. See View Orders.'),
      id,
    )
  const uncertain = async () => {
    const claim = await lookup()
    const reference = claim?.carrierOrderId || claim?.reference
    return settle(
      'BOOKING_UNCONFIRMED',
      'Booking unconfirmed. Do not rebook.' +
        (reference ? ' Courier reference ' + reference + '.' : '') +
        ' Contact support: ' +
        process.env.WA_SUPPORT,
    )
  }
  const existing = await lookup()
  if (existing?.orderId) return success(existing.orderId, existing.awb)
  if (existing && existing.status !== 'booked') return uncertain()
  if (
    !pickup ||
    missing(d, c.config, c.options).length ||
    d._review ||
    (d.payment === 'cod' && !c.s.settings.allowCod)
  ) {
    if (existing) return uncertain()
    return settle('NEEDS_REVIEW', 'Settings or permissions changed. Review in Scan2Ship.')
  }
  if (!existing && input.action === 'auto') {
    const recent = await prisma.orders.findFirst({
      where: { clientId, mobile: d.mobile, created_at: { gte: new Date(Date.now() - 86400000) } },
      select: { id: true },
    })
    if (recent || !c.s.automatic || !c.s.settings.automatic)
      return settle(
        recent ? 'POSSIBLE_DUPLICATE' : 'AWAITING_CONFIRMATION',
        'Review required. Send RESUME ' + r.id,
      )
  }
  const courier = d.courier.toLowerCase()
  if (!existing && courier === 'delhivery') {
    const check = await delhiveryService.validatePincode(
      d.pincode,
      pickup.value,
      clientId,
      d.payment === 'cod' ? 'cod' : 'pre_paid',
    )
    if (!check.success) {
      if (m.attempts < 3) throw Error('Serviceability unavailable')
      return settle(
        'FAILED',
        'Could not verify serviceability. Check courier settings and send RESUME ' + r.id,
      )
    }
    if (!check.serviceable) return settle('NEEDS_REVIEW', 'PIN not serviceable. Change courier or PIN.')
  }
  const fallback = c.config?.enableResellerFallback
  try {
    const { data, status } = await createClientOrder(
      c.user,
      {
        name: d.name,
        address: d.address,
        mobile: d.mobile,
        phone: d.mobile,
        city: d.city,
        state: d.state,
        pincode: d.pincode,
        country: 'India',
        pickup_location: pickup.value,
        courier_service: d.courier,
        weight: d.weight,
        package_value: d.package_value,
        total_items: d.total_items,
        product_description: d.product_description,
        is_cod: d.payment === 'cod',
        cod_amount: d.payment === 'cod' ? d.cod_amount : null,
        reseller_name: d.reseller_name || (fallback ? clean(c.client.companyName) : null),
        reseller_mobile: d.reseller_mobile || (fallback ? c.client.phone : null),
        dtdcProduction: courier === 'dtdc_api' ? d._dtdc === 'live' : undefined,
        creationPattern: 'whatsapp_text',
      },
      key,
    )
    if ('order' in data) return success(data.order.id, data.order.trackingId)
    throw new BookingError('Order validation failed', status)
  } catch (e) {
    const prior = await lookup()
    if (prior?.orderId) return success(prior.orderId, prior.awb)
    if (prior?.status === 'booked' && m.attempts < 3) throw e
    if (prior) return uncertain()
    if (e instanceof BookingError) {
      if (e.status === 402) return settle('AWAITING_CREDITS', 'Recharge credits then send RESUME ' + r.id)
      return settle(
        'FAILED',
        'Order rejected. Review pickup, courier and order details in Scan2Ship before retrying.',
      )
    }
    throw e
  }
}
