import { maskedMerchant } from '@/lib/masked-merchant'
import { clientTrackingUrl, isTrackingAwb, trackingMobile } from '@/lib/tracking-mobile'

export const messageId = '57381'

type Shipment = {
  mobile: string
  reseller_name: string | null
  clients: { companyName: string; trackingCode: number }
  courier_service: string
  tracking_id: string | null
  delhivery_waybill_number: string | null
}

// A pipe or a line break in an order field must never introduce another variable.
function label(value?: string | null) {
  return (value || '')
    .replace(/[|\s\p{Cc}\p{Cf}]+/gu, ' ')
    .trim()
    .slice(0, 100)
}

export function trackingMessage(order: Shipment, serviceName?: string) {
  const url = clientTrackingUrl(order.clients.trackingCode)
  if (!url) return null
  const numbers = trackingMobile(order.mobile)
  const merchant = label(order.reseller_name) || label(order.clients.companyName)
  const code = order.courier_service.trim()
  const courier = label(serviceName) || label(code.replace(/_api$/i, '').replace(/_/g, ' '))
  const waybill = order.delhivery_waybill_number?.trim()
  const awb = order.tracking_id?.trim() || waybill
  if (!numbers || !merchant || !courier || !isTrackingAwb(awb) || (waybill && waybill !== awb)) return null
  return {
    message_id: messageId,
    numbers,
    variables_values: [maskedMerchant(merchant), courier, awb, `${url}?awb=${encodeURIComponent(awb)}`].join('|'),
  }
}

export type Result = {
  state: 'accepted' | 'rejected' | 'unknown' | 'skipped' | 'queued'
  reason?: string
  requestId?: string
}

export async function sendTemplate(
  authorization: string,
  message: { message_id: string; numbers: string; variables_values: string },
): Promise<Result> {
  try {
    const response = await fetch('https://www.fast2sms.com/dev/whatsapp', {
      method: 'POST',
      headers: { authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify(message),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    })
    const data = await response.json().catch(() => null)
    if (
      response.ok &&
      data?.return === true &&
      typeof data.request_id === 'string' &&
      /^[a-z0-9_-]{1,128}$/i.test(data.request_id)
    )
      return { state: 'accepted', requestId: data.request_id }
    // Retry only a definite throttle. A timeout or uncertain receipt may have incurred a charge.
    if (response.status === 429 && data?.return !== true) return { state: 'queued', reason: 'rate_limit' }
    if (
      data?.return === false ||
      (response.status >= 400 && response.status < 500 && response.status !== 408)
    ) {
      const keys = Array.isArray(data?.errors_keys) ? data.errors_keys : []
      const reason = [
        'authorization',
        'message_id',
        'phone_number_id',
        'numbers',
        'variables_values',
        'wallet',
      ].find((key) => keys.includes(key))
      return { state: 'rejected', reason: reason || 'http_' + response.status }
    }
    return { state: 'unknown', reason: 'unconfirmed_response' }
  } catch {
    // Network exceptions and provider responses can echo secrets and customer data.
    return { state: 'unknown', reason: 'network' }
  }
}

export { sendTemplate as sendTracking }
