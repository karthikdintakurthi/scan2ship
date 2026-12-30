import { createHash } from 'node:crypto'
import type { Result } from '@/lib/fast2sms/template'

export type TemplateKind = 'otp' | 'shipment'

// Customer notifications and order intake can share a Meta app and WABA, never a phone ID.
export function notificationRoute() {
  const phone = process.env.WA_NOTIFICATION_PHONE_ID?.trim()
  const account = process.env.WA_NOTIFICATION_WABA_ID?.trim()
  if (!phone || !account || !/^\d{5,24}$/.test(phone) || !/^\d{5,24}$/.test(account)) return null
  if (phone === process.env.WA_PHONE_ID?.trim() || !process.env.WA_SECRET?.trim()) return null
  return { phone, account }
}

export function templateConfig(kind: TemplateKind) {
  const route = notificationRoute()
  const token = process.env.WA_NOTIFICATION_TOKEN?.trim() || process.env.WA_TOKEN?.trim()
  const version = process.env.WA_VERSION?.trim()
  const otp = process.env.WA_OTP_TEMPLATE?.trim()
  const shipment = process.env.WA_SHIPMENT_TEMPLATE?.trim()
  const name = kind === 'otp' ? otp : shipment
  const language =
    (kind === 'otp' ? process.env.WA_OTP_LANGUAGE : process.env.WA_SHIPMENT_LANGUAGE)?.trim() || 'en'
  if (
    !route ||
    !token ||
    !version ||
    !/^v\d+\.\d+$/.test(version) ||
    !process.env.WA_VERIFY?.trim() ||
    !name ||
    otp === shipment ||
    !/^[a-z0-9_]{1,512}$/.test(name) ||
    !/^[a-z]{2,3}(_[A-Z]{2})?$/.test(language)
  )
    return null
  return { ...route, token, version, name, language }
}

export function receiptId(id: unknown) {
  if (typeof id !== 'string' || !/^wamid\.[A-Za-z0-9_+/=.-]{1,512}$/.test(id)) return null
  return 'meta:' + createHash('sha256').update(id).digest('hex')
}

export function metaReason(code: unknown) {
  return typeof code === 'number' && Number.isSafeInteger(code) && code > 0 ? 'meta_' + code : null
}

export type TemplatePayload =
  | { kind: 'otp'; mobile: string; code: string }
  | { kind: 'shipment'; mobile: string; fields: string[] }

export async function sendMetaTemplate(message: TemplatePayload): Promise<Result> {
  const config = templateConfig(message.kind)
  if (!config) return { state: 'rejected', reason: 'meta_configuration' }
  const otp = message.kind === 'otp'
  if (
    !/^[6-9]\d{9}$/.test(message.mobile) ||
    (otp
      ? !/^\d{6}$/.test(message.code)
      : message.fields.length !== 4 || message.fields.some((v) => !v.trim()))
  )
    return { state: 'rejected', reason: 'invalid_template_parameters' }

  const parameters = (otp ? [message.code] : message.fields).map((text) => ({ type: 'text', text }))
  const components = [
    { type: 'body', parameters },
    // Meta's authentication Copy Code button takes the same code as a URL parameter.
    ...(otp ? [{ type: 'button', sub_type: 'url', index: '0', parameters }] : []),
  ]
  try {
    const response = await fetch(`https://graph.facebook.com/${config.version}/${config.phone}/messages`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: '91' + message.mobile,
        type: 'template',
        template: { name: config.name, language: { code: config.language }, components },
      }),
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
      cache: 'no-store',
    })
    const data = await response.json().catch(() => null)
    const requestId = receiptId(data?.messages?.[0]?.id)
    if (response.ok && !data?.error && requestId) return { state: 'accepted', requestId }

    // Never write provider response text, credentials, numbers or template parameters to logs.
    const reason =
      metaReason(data?.error?.code) || (response.ok ? 'unconfirmed_response' : 'http_' + response.status)
    console.warn('WhatsApp template not accepted', { kind: message.kind, status: response.status, reason })
    if (!requestId && response.status === 429) return { state: 'queued', reason }
    if (!requestId && response.status >= 400 && response.status < 500 && response.status !== 408)
      return { state: 'rejected', reason }
    return { state: 'unknown', reason }
  } catch {
    console.warn('WhatsApp template response unavailable', { kind: message.kind })
    return { state: 'unknown', reason: 'network' }
  }
}
