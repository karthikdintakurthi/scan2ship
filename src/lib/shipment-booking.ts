import { createHash, randomUUID } from 'node:crypto'
import type { orders, Prisma, shipment_bookings } from '@prisma/client'
import type { AuthenticatedUser } from './auth-middleware'
import { BookingError } from './booking-error'
import { delhiveryService } from './delhivery'
import { prepareDtdcOrder } from './dtdc/booking'
import { isDtdcCourier } from './dtdc/courier'
import { prisma } from './prisma'

type Input = Prisma.ordersUncheckedCreateInput

// Stable across JSON object key order. Never fingerprint generated timestamps or references.
function digest(value: unknown) {
  const json = JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v)
  return createHash('sha256').update(json).digest('hex')
}

function trackingKey(clientId: string, courier: string, awb?: string | null) {
  return awb?.trim() ? digest([clientId, isDtdcCourier(courier) ? 'dtdc' : courier, awb.trim().toUpperCase()]) : null
}

export async function bookDelhivery(order: Input | orders) {
  const result = await delhiveryService.createOrder(order)
  const awb = String(result.waybill_number ?? '').trim()
  if (!result.success || !awb) throw new Error('Missing confirmed waybill')
  return { awb, carrierOrderId: String(result.order_id ?? '') }
}

export function delhiveryFields(awb: string, carrierOrderId: string | null) {
  return {
    tracking_id: awb, delhivery_waybill_number: awb, delhivery_order_id: carrierOrderId,
    delhivery_api_status: 'success', tracking_status: 'manifested', delhivery_api_error: null,
    last_delhivery_attempt: new Date()
  }
}

async function replay(user: AuthenticatedUser, orderId: number) {
  const order = await prisma.orders.findFirst({ where: { id: orderId, clientId: user.clientId, created_by: user.id } })
  if (!order) throw new BookingError('This order was already submitted and is no longer accessible.', 409)
  return { order, replay: true }
}

function unconfirmed(reference: string, verifyDelhivery = false, originalRequired = false) {
  return new BookingError('Booking unconfirmed. Do not rebook. Check with the courier using reference ' + reference + '.',
    409, undefined, verifyDelhivery ? { action: 'verify-delhivery', originalRequired } : undefined)
}

function conflict(e: unknown): never {
  if (e && typeof e === 'object' && 'code' in e && e.code === 'P2002') {
    throw new BookingError('This submission or tracking number is already in use. Check View Orders.', 409)
  }
  throw e
}

async function reserve(tx: Prisma.TransactionClient, clientId: string, cost: number) {
  const reserved = await tx.client_credits.updateMany({
    where: { clientId, balance: { gte: cost } },
    data: { balance: { decrement: cost }, updatedAt: new Date() }
  })
  if (!reserved.count) throw new BookingError('Insufficient credits', 402)
}

async function release(booking: shipment_bookings, dtdc: boolean, rejected: boolean) {
  const { clientId, requestKey, reservedCredits } = booking
  await prisma.$transaction(async tx => {
    const where = { requestKey, clientId, status: 'processing' }
    if (rejected) await tx.shipment_bookings.delete({ where })
    else await tx.shipment_bookings.update({ where, data: { status: 'unconfirmed', reservedCredits: 0 } })
    if (dtdc) {
      if (rejected) await tx.dtdc_bookings.delete({ where: { requestKey, account: { clientId } } })
      else await tx.dtdc_bookings.update({ where: { requestKey, account: { clientId } }, data: { reservedCredits: 0 } })
    }
    await tx.client_credits.update({ where: { clientId }, data: {
      balance: { increment: reservedCredits }, updatedAt: new Date()
    } })
  })
}

async function finish(tx: Prisma.TransactionClient, booking: shipment_bookings, input: Input, user: AuthenticatedUser) {
  const { clientId, requestKey, reservedCredits, awb, carrierOrderId, reference } = booking
  const courier = input.courier_service.trim().toLowerCase()
  const fields = !awb ? {} : courier === 'delhivery' ? delhiveryFields(awb, carrierOrderId) : { tracking_id: awb }
  // Only one transaction can settle an AWB, even if two clients recover it together.
  const order = await tx.orders.create({ data: { ...input, ...fields, reference_number: reference } })
  await tx.shipment_bookings.update({
    where: { requestKey, clientId, status: booking.status, orderId: null },
    data: { status: 'completed', orderId: order.id, reservedCredits: 0, trackingKey: trackingKey(clientId, courier, order.tracking_id) }
  })
  if (courier === 'dtdc_api') {
    await tx.dtdc_bookings.update({
      where: { requestKey, account: { clientId }, AND: { orderId: null } }, data: { orderId: order.id, awb, reservedCredits: 0 }
    })
  }
  const credits = await tx.client_credits.update({
    where: { clientId }, data: { totalUsed: { increment: reservedCredits }, updatedAt: new Date() },
    include: { clients: { select: { companyName: true } } }
  })
  await tx.credit_transactions.create({ data: {
    id: randomUUID(), clientId, clientName: credits.clients.companyName, userId: user.id, orderId: order.id,
    type: 'DEDUCT', feature: 'ORDER', description: 'Order creation', amount: reservedCredits, balance: credits.balance
  } })
  return { order, replay: false }
}

export function shipmentRequestKey(clientId:string, userId:string, submission:string) {
  return digest([clientId, userId, submission])
}

async function recoverDelhivery(user: AuthenticatedUser, booking: shipment_bookings, input: Input, awb: string, cost: number) {
  const { clientId, requestKey, reference } = booking
  if (user.role === 'child_user') {
    const pickup = await prisma.pickup_locations.findFirst({
      where: { clientId, value: input.pickup_location, id: { in: user.pickupLocations ?? [] } }, select: { id: true }
    })
    if (!pickup) throw new BookingError('This pickup is unavailable for your account.', 403)
  }
  const verified = await delhiveryService.verifyWaybill(clientId, input.pickup_location, reference, awb, input.name, input.pincode)
    .catch(() => false)
  if (!verified) throw new BookingError('Could not verify the waybill for ' + reference + '. Check with Delhivery. Do not rebook.', 409)

  // The timeout released the original reservation. Reclaim it and settle atomically.
  return prisma.$transaction(async tx => {
    const claimed = await tx.shipment_bookings.updateMany({
      where: { clientId, requestKey, status: 'unconfirmed', orderId: null, reservedCredits: 0, awb: null },
      data: { status: 'booked', awb, carrierOrderId: reference, reservedCredits: cost }
    })
    if (!claimed.count) throw new BookingError('This booking changed. Check View Orders.', 409)
    const existing = await tx.orders.findFirst({
      where: { clientId, OR: [{ delhivery_waybill_number: awb }, { tracking_id: awb }] }, select: { id: true }
    })
    if (existing) throw new BookingError('This waybill already belongs to an order. Check View Orders.', 409)
    await reserve(tx, clientId, cost)
    return finish(tx, { ...booking, status: 'booked', awb, carrierOrderId: reference, reservedCredits: cost }, input, user)
  }).catch(conflict)
}

export async function submitOrder(user: AuthenticatedUser, input: Input, submission: string | null,
  cost: number, options: { skipTracking: boolean; customReference?: string; production?: boolean; finishOnly?: boolean; recoveryWaybill?: string }) {
  if (!submission || !/^[a-zA-Z0-9._:-]{1,128}$/.test(submission)) {
    throw new BookingError('An Idempotency-Key is required. Refresh the order form and try again.')
  }
  const { clientId } = user
  if (input.clientId !== clientId || input.created_by !== user.id) throw new BookingError('Invalid order owner.', 403)
  const courier = input.courier_service.trim().toLowerCase()
  const requestKey = shipmentRequestKey(clientId, user.id, submission)
  const fingerprint = digest({ ...input, created_at: undefined, updated_at: undefined,
    reference_number: options.customReference, skipTracking: options.skipTracking, production: options.production })
  const where = { requestKey, clientId }
  let booking = await prisma.shipment_bookings.findUnique({ where })
  const immediate = courier === 'delhivery' && !options.skipTracking
  if (options.recoveryWaybill && immediate && booking?.status === 'unconfirmed' && booking.fingerprint === fingerprint &&
      !booking.orderId && !booking.carrierOrderId && (!input.tracking_id || input.tracking_id === options.recoveryWaybill)) {
    return recoverDelhivery(user, booking, input, options.recoveryWaybill, cost)
  }
  // Recovery may settle an existing waybill or replay a saved order, never initiate a carrier request.
  if ((options.finishOnly || options.recoveryWaybill !== undefined) && (!booking || booking.fingerprint !== fingerprint ||
      (!booking.orderId && (booking.status !== 'booked' || !booking.awb)))) {
    throw new BookingError('Could not verify the original shipment. Check View Orders and the courier before continuing.', 409)
  }
  if (booking?.orderId) {
    const previous = await replay(user, booking.orderId)
    if (booking.fingerprint === fingerprint) return previous
    const { order } = previous
    const reference = order.reference_number || booking.reference || 'ORDER-' + order.id
    if (booking.status !== 'completed' || ['booking', 'unconfirmed'].includes(order.delhivery_api_status || '') ||
        /unconfirmed|timed? ?out|fetch failed/i.test(order.delhivery_api_error || '')) {
      throw unconfirmed(reference)
    }
    throw new BookingError('Order ' + reference + ' already exists with different details.', 409, {
      reference,
      trackingId: order.tracking_id,
      // Repeated confirmations from the same stale form must converge on one new claim.
      nextKey: digest(['next-order', requestKey])
    })
  }
  if (booking && booking.status !== 'booked') {
    if (booking.status === 'processing' && Date.now() - booking.createdAt.getTime() < 60000) {
      throw new BookingError('Booking in progress. Wait and submit the same order again.', 409)
    }
    throw unconfirmed(booking.carrierOrderId || booking.reference,
      booking.status === 'unconfirmed' && !booking.carrierOrderId, booking.fingerprint !== fingerprint)
  }
  if (booking && booking.fingerprint !== fingerprint) {
    throw new BookingError('Carrier assigned ' + booking.awb + '. Restore the original details to finish saving. Do not rebook.',
      409, undefined, { action: 'finish', originalRequired: true })
  }

  const dtdc = courier === 'dtdc_api' ? await prepareDtdcOrder(user, input, requestKey, options.production) : null
  const data = dtdc?.data ?? input
  const claim = {
    requestKey, clientId, fingerprint, carrierOrderId: dtdc?.claim?.id,
    reference: input.reference_number || '', reservedCredits: cost,
    trackingKey: trackingKey(clientId, courier, input.tracking_id)
  }

  // Rows created by the original DTDC flow still protect their original submission keys.
  if (!booking && dtdc?.booking) {
    const old = dtdc.booking
    if (old.orderId) return replay(user, old.orderId)
    if (!old.awb) throw unconfirmed(old.id)
    booking = await prisma.shipment_bookings.create({
      data: { ...claim, status: 'booked', awb: old.awb, reservedCredits: old.reservedCredits }
    }).catch(conflict)
  }
  if (!booking) {
    if (input.tracking_id && await prisma.orders.findFirst({
      where: { clientId, tracking_id: { equals: input.tracking_id, mode: 'insensitive' },
        courier_service: isDtdcCourier(courier) ? { startsWith: 'dtdc', mode: 'insensitive' } : { equals: courier, mode: 'insensitive' } },
      select: { id: true }
    })) throw new BookingError('This tracking number is already assigned to an order.', 409)

    const result = await prisma.$transaction(async tx => {
      const row = await tx.shipment_bookings.create({ data: claim })
      if (dtdc?.claim) await tx.dtdc_bookings.create({ data: dtdc.claim })
      await reserve(tx, clientId, cost)
      if (!immediate && !dtdc) return finish(tx, row, data, user)
      return row
    }).catch(conflict)
    if ('order' in result) return result
    booking = result

    // The unique claim is committed before contacting a carrier. No network I/O inside a DB transaction.
    let confirmed
    try {
      if (dtdc) {
        if (!dtdc.send) throw new Error('Missing DTDC claim')
        confirmed = { awb: await dtdc.send(), carrierOrderId: dtdc.claim.id }
      } else {
        confirmed = await bookDelhivery(data)
      }
    } catch (e) {
      await release(booking, !!dtdc, e instanceof BookingError)
      if (e instanceof BookingError) throw e
      throw unconfirmed(dtdc?.claim?.id ?? booking.reference, immediate)
    }

    // Persist the carrier result separately. Replaying after a local failure only retries settlement.
    try {
      booking = await prisma.shipment_bookings.update({
        where: { ...where, status: 'processing' }, data: { ...confirmed, status: 'booked' }
      })
    } catch {
      throw new BookingError('Carrier assigned ' + confirmed.awb + '. Saving could not be confirmed. Do not rebook.', 500)
    }
  }

  const confirmed = booking
  try {
    return await prisma.$transaction(tx => finish(tx, confirmed, data, user))
  } catch {
    throw new BookingError('Carrier assigned ' + confirmed.awb + '. Submit this same request to finish saving. Do not start a new booking.',
      500, undefined, { action: 'finish', originalRequired: false })
  }
}
