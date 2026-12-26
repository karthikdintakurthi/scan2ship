import type { Context } from './context'
import { sendReaction } from './meta'

const reactions: Record<string, string> = {
  PROCESSING: '⏳',
  BOOKING: '⏳',
  AWAITING_INFORMATION: '❓',
  AWAITING_SELECTION: '❓',
  AWAITING_CONFIRMATION: '🟠',
  NEEDS_REVIEW: '⚠️',
  AWAITING_CREDITS: '⚠️',
  POSSIBLE_DUPLICATE: '⚠️',
  BOOKING_UNCONFIRMED: '⚠️',
  COMPLETED: '✅',
  FAILED: '❌',
  CANCELLED: '🚫',
}

export function destination(s: Context['s']) {
  if (!s.lastInbound || Date.now() - s.lastInbound.getTime() >= 86400000) return null
  if (s.verifiedPhone) return { to: s.verifiedPhone }
  return s.identity ? { recipient: s.identity } : null
}

// Best effort only. A reaction must never cause a retry of the enclosing job.
export async function react(c: Context, messageId: string | null, status: string) {
  const target = destination(c.s)
  const emoji = reactions[status]
  if (!messageId || !target || !emoji) return
  try {
    await sendReaction(target, messageId, emoji)
  } catch {
    console.warn('WhatsApp reaction unavailable', { status })
  }
}

export function orderLinks(orderId: number) {
  // Never construct links from an inbound message or request Host header.
  const fallback =
    process.env.NODE_ENV === 'development' ? 'http://localhost:3000' : 'https://app.scan2ship.in'
  let origin = fallback
  try {
    const url = new URL(process.env.WA_APP_ORIGIN || fallback)
    if (
      url.protocol === 'https:' ||
      (process.env.NODE_ENV !== 'production' &&
        url.protocol === 'http:' &&
        ['localhost', '127.0.0.1'].includes(url.hostname))
    )
      origin = url.origin
  } catch {
    // A configuration typo must not prevent settlement of a booked order.
  }
  const view = origin + '/view-orders/' + orderId
  return { view, download: view + '?download=waybill' }
}

export function orderCreated(
  orderId: number,
  awb: string | null | undefined,
  courier: string,
  reference?: string,
) {
  const links = orderLinks(orderId)
  return [
    '✅ *Order #' + orderId + ' created*',
    ...(reference ? ['Reference: ' + reference] : []),
    'Courier: ' + courier,
    awb ? 'AWB ' + awb : 'Tracking pending. No AWB assigned yet.',
    '',
    'View order: ' + links.view,
    'Download waybill: ' + links.download,
  ].join('\n')
}

export function bookingNotice(status: string, message: string) {
  const headings: Record<string, string> = {
    BOOKING_UNCONFIRMED: 'Booking unconfirmed',
    FAILED: 'Order not created',
    AWAITING_CREDITS: 'Credits required',
    POSSIBLE_DUPLICATE: 'Possible duplicate',
    AWAITING_CONFIRMATION: 'Confirmation required',
    NEEDS_REVIEW: 'Review required',
  }
  const heading = headings[status]
  return heading ? reactions[status] + ' *' + heading + '*\n' + message : message
}
