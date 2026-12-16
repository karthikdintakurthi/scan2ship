import { createHash, randomUUID } from 'node:crypto'
import { Prisma, type dtdc_accounts } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { shipmentDimensionCm } from '@/lib/shipment-dimensions'
import { readCredentials } from './credentials'
import type { AuthenticatedUser } from '@/lib/auth-middleware'

export class BookingError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function parcelDimensions(order: Prisma.ordersUncheckedCreateInput) {
  return {
    shipment_length: Number(shipmentDimensionCm(order.shipment_length)),
    shipment_breadth: Number(shipmentDimensionCm(order.shipment_breadth)),
    shipment_height: Number(shipmentDimensionCm(order.shipment_height))
  }
}

export function bookingPayload(account: dtdc_accounts, order: Prisma.ordersUncheckedCreateInput, reference: string) {
  const { shipment_length: length, shipment_breadth: width, shipment_height: height } = parcelDimensions(order)
  if ([length, width, height, order.package_value, order.weight].some(v => !v || !Number.isFinite(v) || v <= 0)) {
    throw new BookingError('DTDC requires positive length, width, height, weight and package value.')
  }
  if (!Number.isSafeInteger(order.total_items) || order.total_items < 1 ||
      !/^[1-9]\d{5}$/.test(order.pincode) || !/^india$/i.test(order.country) ||
      [order.name, order.address, order.city, order.state].some(v => typeof v !== 'string' || !v.trim())) {
    throw new BookingError('Check the item count and full Indian delivery address for DTDC.')
  }
  if (order.is_cod && (!order.cod_amount || !Number.isFinite(order.cod_amount) || order.cod_amount <= 0)) {
    throw new BookingError('DTDC requires a positive COD amount.')
  }
  return { consignments: [{
    customer_code: account.customerCode, service_type_id: account.serviceType,
    load_type: 'NON-DOCUMENT', consignment_type: 'Forward',
    description: order.product_description?.slice(0, 250) || account.commodity.slice(0, 250),
    dimension_unit: 'CM', length: String(length), width: String(width), height: String(height),
    weight_unit: 'KG', weight: String(order.weight / 1000),
    declared_value: String(order.package_value), num_pieces: '1',
    origin_details: { name: account.senderName, phone: account.phone, address_line_1: account.address,
      city: account.city, state: account.state, pincode: account.pincode },
    destination_details: { name: order.name, phone: order.mobile.replace(/\D/g, '').slice(-10),
      address_line_1: order.address, city: order.city, state: order.state, pincode: order.pincode },
    customer_reference_number: reference, reference_number: '',
    cod_collection_mode: order.is_cod ? 'CASH' : '', cod_amount: order.is_cod ? String(order.cod_amount) : '',
    commodity_id: account.commodity, is_risk_surcharge_applicable: account.riskSurcharge,
    eway_bill: order.ewbn, invoice_number: order.invoice_number, invoice_date: order.invoice_date
  }] }
}

// DTDC can reject an individual consignment in an otherwise successful response.
// Only inspect diagnostic fields. The rest of the response can echo the request.
function rejectionReason(value: unknown, depth = 0): string {
  if (typeof value === 'string') {
    const text = value.trim()
    return /^(ok|success|failed|failure|error|false|null)$/i.test(text) ? '' : text
  }
  if (!value || typeof value !== 'object' || depth >= 4) return ''
  const fields = ['reason', 'failure_reason', 'error_message', 'errorMessage', 'message', 'error', 'errors', 'remarks', 'details']
  const candidates = Array.isArray(value) ? value.slice(0, 5) : fields.map(field => (value as Record<string, unknown>)[field])
  for (const candidate of candidates) {
    const reason = rejectionReason(candidate, depth + 1)
    if (reason) return reason
  }
  return ''
}

function declined(reason: string, shipment: ReturnType<typeof bookingPayload>['consignments'][number], key: string) {
  const { origin_details: sender, destination_details: recipient } = shipment
  let detail = reason
  for (const secret of [key, shipment.customer_code, sender.address_line_1, recipient.address_line_1,
    sender.phone, recipient.phone, sender.name, recipient.name]) {
    if (secret) detail = detail.replaceAll(secret, '[redacted]')
  }
  detail = detail.replace(/\s+/g, ' ').trim()
  if (!detail || /[<>{}]|https?:\/\/|api[_ -]?key|authorization|bearer |password|token|stack trace/i.test(detail)) {
    return new BookingError(`DTDC declined the shipment without a usable reason. Contact DTDC with reference ${shipment.customer_reference_number}.`, 422)
  }
  detail = detail.replace(/\S+@\S+|\b\d{10,}\b/g, '[redacted]').slice(0, 300)
  return new BookingError(`DTDC declined the shipment. ${detail}`, 422)
}

export async function sendBooking(account: dtdc_accounts, payload: ReturnType<typeof bookingPayload>, key: string) {
  const host = account.production ? 'https://pxapi.dtdc.in' : 'https://alphademodashboardapi.shipsy.io'
  const response = await fetch(host + '/api/customer/integration/consignment/softdata', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'api-key': key },
    body: JSON.stringify(payload), cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(12000)
  })
  if (response.status === 401) throw new BookingError('DTDC rejected the API key. Contact your super admin.', 422)
  if (!response.ok && response.status !== 400) throw new Error('Unknown booking outcome')
  const shipment = payload.consignments[0]
  const result = await response.json().catch(() => null)
  const item = Array.isArray(result?.data) && result.data.length === 1 ? result.data[0] : null
  const reference = shipment.customer_reference_number
  const matches = !item?.customer_reference_number || item.customer_reference_number === reference
  if (response.status === 400 || (item?.success === false && matches)) {
    const reason = matches ? rejectionReason(item) || rejectionReason(result) : ''
    throw declined(reason, shipment, key)
  }
  if (result?.status !== 'OK' || item?.success !== true || item.customer_reference_number !== reference ||
      typeof item.reference_number !== 'string' || !item.reference_number.trim()) throw new Error('Unconfirmed AWB')
  return item.reference_number.trim() as string
}

export async function createDtdcOrder(user: AuthenticatedUser, input: Prisma.ordersUncheckedCreateInput,
  submission: string | null, cost: number, production?: boolean) {
  const { clientId } = user
  const pickup = input.pickup_location
  if (typeof pickup !== 'string' || input.tracking_id || typeof input.is_cod !== 'boolean') {
    throw new BookingError('Select a pickup location and payment type. DTDC assigns the tracking number.')
  }
  const locations = await prisma.pickup_locations.findMany({ where: { clientId, value: pickup }, select: { id: true } })
  if (locations.length !== 1 || (user.role === 'child_user' && !user.pickupLocations?.includes(locations[0].id))) {
    throw new BookingError('This DTDC pickup is unavailable for your account.', 403)
  }
  // Reconstruct the write before calling the carrier. Never pass nested client input to Prisma.
  const data: Prisma.ordersUncheckedCreateInput = {
    clientId, created_by: user.id, sub_group: input.sub_group, reference_number: input.reference_number,
    name: input.name, mobile: input.mobile, phone: input.phone, address: input.address, city: input.city,
    state: input.state, pincode: input.pincode, country: input.country, pickup_location: pickup,
    package_value: input.package_value, weight: input.weight, total_items: input.total_items,
    ...parcelDimensions(input), courier_service: 'dtdc_api', tracking_status: 'manifested',
    is_cod: input.is_cod, cod_amount: input.is_cod ? input.cod_amount : null,
    reseller_name: input.reseller_name, reseller_mobile: input.reseller_mobile, seller_address: input.seller_address,
    product_description: input.product_description, product_details: input.product_details,
    products: typeof input.products === 'string' ? input.products : undefined,
    invoice_date: input.invoice_date, invoice_number: input.invoice_number, ewbn: input.ewbn, updated_at: new Date()
  }
  const numeric = new Set(['package_value', 'weight', 'total_items', 'cod_amount', 'shipment_length', 'shipment_breadth', 'shipment_height'])
  for (const [field, value] of Object.entries(data)) {
    if (value == null || field === 'updated_at' || field === 'is_cod') continue
    if (numeric.has(field) ? !Number.isFinite(value) : typeof value !== 'string') {
      throw new BookingError('Invalid DTDC order field: ' + field)
    }
  }
  const requestKey = digest([clientId, user.id, submission || randomUUID()])
  const fingerprint = digest({ ...data, updated_at: undefined, reference_number: undefined })
  let booking = await prisma.dtdc_bookings.findUnique({ where: { requestKey } })
  if (booking && booking.fingerprint !== fingerprint) {
    throw new BookingError('This submission has changed. Check the previous DTDC booking before starting a new order.', 409)
  }
  if (booking?.orderId) {
    const order = await prisma.orders.findFirst({ where: { id: booking.orderId, clientId, created_by: user.id } })
    if (!order) throw new BookingError('This shipment was already booked. Check DTDC before continuing.', 409)
    return { order, replay: true }
  }
  if (!booking) {
    const service = await prisma.courier_services.findFirst({ where: { clientId, code: 'dtdc_api', isActive: true } })
    const account = await prisma.dtdc_accounts.findFirst({ where: { clientId, pickup, enabled: true } })
    if (!service || !account) throw new BookingError('Ask a super admin to enable DTDC API for this pickup.', 422)
    if (production !== undefined && account.production !== production) {
      throw new BookingError('DTDC environment changed. Reload the form and check the booking mode.', 409)
    }
    const id = 'S2S' + randomUUID().replaceAll('-', '').slice(0, 20)
    const payload = bookingPayload(account, data, id)
    const { apiKey } = readCredentials(account)
    try {
      // Reserve the credit and claim the request together before a billable API call.
      booking = await prisma.$transaction(async tx => {
        const claim = await tx.dtdc_bookings.create({
          data: { id, accountId: account.id, requestKey, fingerprint, reservedCredits: cost }
        })
        const reserved = await tx.client_credits.updateMany({
          where: { clientId, balance: { gte: cost } },
          data: { balance: { decrement: cost }, updatedAt: new Date() }
        })
        if (!reserved.count) throw new BookingError('Insufficient credits', 402)
        return claim
      })
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new BookingError('DTDC booking already in progress. Check View Orders.', 409)
      }
      throw e
    }
    try {
      const awb = await sendBooking(account, payload, apiKey)
      booking = await prisma.dtdc_bookings.update({ where: { id }, data: { awb } })
    } catch (e) {
      // Only an explicit rejection is safe to resubmit. Preserve unknown outcomes.
      await prisma.$transaction(async tx => {
        const released = await tx.dtdc_bookings.updateMany({
          where: { id, awb: null, reservedCredits: cost }, data: { reservedCredits: 0 }
        })
        if (released.count) {
          await tx.client_credits.update({
            where: { clientId }, data: { balance: { increment: cost }, updatedAt: new Date() }
          })
          if (e instanceof BookingError) await tx.dtdc_bookings.delete({ where: { id } })
        }
      })
      if (e instanceof BookingError) throw e
    }
  }
  const { id, awb, reservedCredits } = booking
  if (!awb) throw new BookingError('DTDC booking unconfirmed. Do not rebook. Check with DTDC using reference ' + id, 409)
  try {
    const order = await prisma.$transaction(async tx => {
      const credits = await tx.client_credits.update({
        where: { clientId },
        data: { totalUsed: { increment: reservedCredits }, updatedAt: new Date() },
        include: { clients: { select: { companyName: true } } }
      })
      const order = await tx.orders.create({ data: { ...data, tracking_id: awb } })
      const linked = await tx.dtdc_bookings.updateMany({ where: { id, orderId: null }, data: { orderId: order.id, reservedCredits: 0 } })
      if (!linked.count) throw new Error('Already finalized')
      await tx.credit_transactions.create({ data: {
        id: randomUUID(), clientId, clientName: credits.clients.companyName, userId: user.id, orderId: order.id,
        type: 'DEDUCT', feature: 'ORDER', description: 'Order creation', amount: reservedCredits, balance: credits.balance
      } })
      return order
    })
    return { order, replay: false }
  } catch {
    throw new BookingError('DTDC assigned AWB ' + awb + '. Retry the same submission to finish saving. Do not start a new booking.', 409)
  }
}
