import type { Prisma, whatsapp_messages as Message } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { createClientOrder } from '@/lib/order-creation'
import { shipmentRequestKey } from '@/lib/shipment-booking'
import { delhiveryService } from '@/lib/delhivery'
import { BookingError } from '@/lib/booking-error'
import { open, reply, type Envelope } from './meta'
import { bookingNotice, orderCreated } from './feedback'
import { finish } from './conversation'
import { clean, missing, type Fields } from './fields'
import { fieldNames, applyRequirements } from './rules'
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
  const settle = (status: string, text: string, orderId?: number, needs?: string[]) =>
    prisma.$transaction(async (tx) => {
      await tx.whatsapp_order_requests.update({
        where: { id: r.id, version: r.version },
        data: { status, orderId, missing: needs, version: { increment: 1 } },
      })
      await finish(tx, m, r.id)
      await reply(
        tx,
        m.senderId,
        m.key,
        {
          text: bookingNotice(status, text) + '\n' + r.id,
          version: r.version + 1,
          feedback: status,
        },
        r.id,
      )
    })
  const courierName = c.options.courier.find((o) => o.id === d.courier)?.label || d.courier
  const success = (id: number, awb: string | null | undefined) =>
    settle('COMPLETED', orderCreated(id, awb, courierName, d.reference_number), id)
  const uncertain = async () => {
    const claim = await lookup()
    const reference = claim?.carrierOrderId || claim?.reference
    return settle(
      'BOOKING_UNCONFIRMED',
      'Do not rebook.' +
        (reference ? ' Courier reference ' + reference + '.' : '') +
        ' Contact support: ' +
        process.env.WA_SUPPORT,
    )
  }
  const existing = await lookup()
  if (existing?.orderId) return success(existing.orderId, existing.awb)
  if (existing && existing.status !== 'booked') return uncertain()
  applyRequirements(d, c.rules)
  const needs = missing(d, c.config, c.options, c.rules)
  const labels = fieldNames(c.rules)
  if (!existing && needs.length && !d._review) {
    return settle(
      'AWAITING_INFORMATION',
      'Please provide ' + needs.map((k) => labels[k]).join(', ') + '.',
      undefined,
      needs,
    )
  }
  if (!pickup || needs.length || d._review || (d.payment === 'cod' && !c.s.settings.allowCod)) {
    if (existing) return uncertain()
    return settle('NEEDS_REVIEW', 'Settings or permissions changed. Review in Scan2Ship.')
  }
  // The worker serializes bookings per client. Check the raw reference, not
  // just the formatted reference with this recipient's mobile appended.
  if (!existing && c.s.settings.preventDuplicateReferences && d.reference_number) {
    const [used] = await prisma.$queryRaw<{ found: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM orders WHERE "clientId" = ${clientId} AND
          (lower(reference_number) = lower(${d.reference_number})
           OR lower(reference_number) = lower(${d.reference_number}) || '-' || right(mobile,10))
        UNION ALL
        SELECT 1 FROM shipment_bookings WHERE "clientId" = ${clientId} AND
          lower(regexp_replace(reference, '-[0-9]{10}$', '')) = lower(${d.reference_number})
      ) AS found
    `
    if (used.found)
      return settle(
        'AWAITING_INFORMATION',
        labels.reference_number + ' already used. Send a different reference or CANCEL.',
        undefined,
        ['reference_number'],
      )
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
        product_details: d.product_details || null,
        reference_number: d.reference_number || undefined,
        is_cod: d.payment === 'cod',
        cod_amount: d.payment === 'cod' ? d.cod_amount : null,
        reseller_name:
          d.reseller_name ||
          (fallback && c.rules.reseller_name?.mode !== 'optional' ? clean(c.client.companyName) : null),
        reseller_mobile:
          d.reseller_mobile ||
          (fallback && c.rules.reseller_mobile?.mode !== 'optional' ? c.client.phone : null),
        dtdcProduction: courier === 'dtdc_api' ? d._dtdc === 'live' : undefined,
        creationPattern: d._source === 'image' ? 'image_ai' : 'whatsapp_text',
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

// Last-resort worker failure. Check the committed carrier claim before deciding
// whether it is safe to report a failure. Never retry shipment creation here.
export async function reportExhaustedBooking(tx: Prisma.TransactionClient, m: Message) {
  if (!m.requestId) return
  const r = await tx.whatsapp_order_requests.findFirst({
    where: { id: m.requestId, senderId: m.senderId, status: 'BOOKING' },
    select: { clientId: true, version: true, sender: { select: { userId: true } } },
  })
  if (!r) return
  const requestKey = shipmentRequestKey(r.clientId, r.sender.userId, 'whatsapp:' + m.requestId)
  const claim = await tx.shipment_bookings.findUnique({ where: { requestKey, clientId: r.clientId } })
  const order = claim?.orderId
    ? await tx.orders.findFirst({
        where: { id: claim.orderId, clientId: r.clientId },
        select: { id: true, tracking_id: true, courier_service: true },
      })
    : null
  const status = order ? 'COMPLETED' : claim ? 'BOOKING_UNCONFIRMED' : 'FAILED'
  const text = order
    ? orderCreated(order.id, order.tracking_id || claim?.awb, order.courier_service)
    : bookingNotice(
        status,
        claim
          ? 'Do not rebook. Contact ' + process.env.WA_SUPPORT
          : 'Check the request in Scan2Ship or contact ' + process.env.WA_SUPPORT,
      )
  const version = r.version + 1
  await tx.whatsapp_order_requests.update({
    where: { id: m.requestId, version: r.version, status: 'BOOKING' },
    data: { status, version, orderId: order?.id },
  })
  await reply(
    tx,
    m.senderId,
    m.key,
    { text: text + '\n' + m.requestId, version, feedback: status },
    m.requestId,
  )
}
