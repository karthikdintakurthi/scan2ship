import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import { prisma } from '@/lib/prisma'
import { notificationRoute } from './customer-templates'
import { recordTemplateStatus, type TemplateStatus } from './template-receipts'
import type { Prisma } from '@prisma/client'
import type { OrderImage } from './media'

export function enabled() {
  return process.env.WA_ENABLED === 'true'
}
export function configured() {
  return (
    enabled() &&
    ['WA_PHONE_ID', 'WA_WABA_ID', 'WA_VERIFY', 'WA_SECRET', 'WA_TOKEN', 'WA_SUPPORT', 'OPENAI_API_KEY'].every(
      (k) => process.env[k]?.trim(),
    ) &&
    /^v\d+\.\d+$/.test(process.env.WA_VERSION || '') &&
    /^[a-f0-9]{64}$/i.test(process.env.WA_VAULT || '')
  )
}
export function seal(data: unknown) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(process.env.WA_VAULT!, 'hex'), iv)
  return Buffer.concat([
    iv,
    cipher.update(JSON.stringify(data)),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString('base64')
}
export function open<T>(payload: string): T {
  const b = Buffer.from(payload, 'base64')
  const d = createDecipheriv('aes-256-gcm', Buffer.from(process.env.WA_VAULT!, 'hex'), b.subarray(0, 12))
  d.setAuthTag(b.subarray(-16))
  return JSON.parse(Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString())
}
export function validSignature(bytes: Buffer, header: string | null) {
  if (!header || !/^sha256=[a-f0-9]{64}$/.test(header)) return false
  return timingSafeEqual(
    createHmac('sha256', process.env.WA_SECRET!).update(bytes).digest(),
    Buffer.from(header.slice(7), 'hex'),
  )
}
export const hash = (s: string) => createHash('sha256').update(s).digest('hex')
export type Choice = { id: string; title: string }
export type Envelope = {
  text: string
  image?: OrderImage
  choices?: Choice[]
  feedback?: string
  action?: string
  version?: number
  fields?: Record<string, string>
  actor?: string
  versions?: number[]
  pending?: string
  at?: number
  ids?: string[]
}

export async function reply(
  tx: Prisma.TransactionClient,
  senderId: string,
  key: string,
  body: Envelope,
  requestId?: string,
) {
  await tx.whatsapp_messages.create({
    data: { senderId, key: 'out:' + key, requestId, direction: 'out', payload: seal(body) },
  })
}

type Attachment = { id?: string; caption?: string; mime_type?: string; sha256?: string }
type Incoming = {
  from?: string
  from_user_id?: string
  id: string
  timestamp: string
  type: string
  text?: { body: string }
  image?: Attachment
  document?: Attachment
  interactive?: { button_reply?: Choice; list_reply?: Choice }
  context?: { id?: string }
}
type Event = {
  object: string
  entry?: {
    id: string
    changes?: {
      field: string
      value: {
        metadata?: { phone_number_id: string }
        messages?: Incoming[]
        statuses?: TemplateStatus[]
      }
    }[]
  }[]
}

// Only these fixed labels can reach inbound diagnostics. Never pass webhook data to the logger.
type Outcome =
  | 'other_object' | 'other_field' | 'notifications_inbound' | 'notifications_status'
  | 'orders_off' | 'account_mismatch' | 'phone_mismatch' | 'orders_status' | 'empty_change'
  | 'unsupported_message' | 'no_sender' | 'invalid_body' | 'invalid_time' | 'duplicate'
  | 'verify_unmatched_or_expired' | 'verify_phone_mismatch' | 'verify_conflict' | 'verified'
  | 'unlinked_sender' | 'ambiguous_sender' | 'identity_mismatch' | 'phone_changed'
  | 'before_verification' | 'inactive_user' | 'rate_limited' | 'queued'

async function receive(m: Incoming, note: (outcome: Outcome) => undefined) {
  if (!m?.id || !['interactive', 'text', 'image', 'document'].includes(m.type)) return note('unsupported_message')
  const phone = typeof m.from === 'string' && /^\d{7,15}$/.test(m.from) ? m.from : undefined
  const identity = (typeof m.from_user_id === 'string' && m.from_user_id) || undefined
  if (!phone && !identity) return note('no_sender')
  const choice =
    m.type === 'interactive' ? m.interactive?.button_reply || m.interactive?.list_reply : undefined
  const file = m.type === 'image' ? m.image : m.type === 'document' ? m.document : undefined
  const image: OrderImage | undefined = file && {
    id: typeof file.id === 'string' ? file.id : '',
    mime: typeof file.mime_type === 'string' ? file.mime_type : '',
    sha256: typeof file.sha256 === 'string' ? file.sha256 : undefined,
  }
  if (file && file.caption != null && typeof file.caption !== 'string') return note('invalid_body')
  const text = file ? (file.caption ?? '').trim() : m.type === 'text' ? m.text?.body?.trim() : choice?.id
  const time = Number(m.timestamp) * 1000
  if (typeof text !== 'string' || (!text && !image) || text.length > 4096) return note('invalid_body')
  if (
    !Number.isFinite(time) ||
    time > Date.now() + 60000 ||
    time < Date.now() - 7 * 86400000
  )
    return note('invalid_time')
  const key = hash(JSON.stringify([process.env.WA_WABA_ID, process.env.WA_PHONE_ID, m.id]))
  const verify = m.type === 'text' && /^VERIFY ([a-f\d]{24})$/i.exec(text)
  return prisma.$transaction(async (tx) => {
    if (await tx.whatsapp_messages.findUnique({ where: { key }, select: { id: true } })) return note('duplicate')
    if (verify) {
      const sender = await tx.whatsapp_senders.findFirst({
        where: {
          challenge: hash(verify[1]),
          active: true,
          verifiedAt: null,
          expires: { gt: new Date() },
          settings: { enabled: true },
        },
      })
      if (!sender) return note('verify_unmatched_or_expired')
      if (phone && phone !== sender.phone) return note('verify_phone_mismatch')
      // A private, one-time code binds a phone-hidden identity. Never trust its typed phone number.
      const conflict = await tx.whatsapp_senders.findFirst({
        where: { OR: [{ verifiedPhone: sender.phone }, ...(identity ? [{ identity }] : [])] },
      })
      if (conflict) return note('verify_conflict')
      await tx.whatsapp_senders.update({
        where: { id: sender.id, challenge: hash(verify[1]), active: true },
        data: {
          identity,
          verifiedPhone: phone || null,
          verifiedAt: new Date(),
          challenge: null,
          lastInbound: new Date(time),
        },
      })
      await reply(tx, sender.id, key, {
        text: 'Your WhatsApp account is linked to Scan2Ship. Send one address per message as text, a photo or a screenshot. Send HELP for support.',
      })
      note('verified')
      return true
    }
    const matches = await tx.whatsapp_senders.findMany({
      where: {
        active: true,
        verifiedAt: { not: null },
        settings: { enabled: true },
        OR: [...(identity ? [{ identity }] : []), ...(phone ? [{ verifiedPhone: phone }] : [])],
      },
      take: 2,
    })
    const s = matches[0]
    if (matches.length !== 1) return note(matches.length ? 'ambiguous_sender' : 'unlinked_sender')
    if (identity && s.identity && s.identity !== identity) return note('identity_mismatch')
    if (phone && s.verifiedPhone && s.verifiedPhone !== phone) return note('phone_changed')
    if (time + 1000 < s.verifiedAt!.getTime()) return note('before_verification')
    if (
      !(await tx.users.findFirst({
        where: { id: s.userId, clientId: s.clientId, isActive: true, clients: { isActive: true } },
        select: { id: true },
      }))
    )
      return note('inactive_user')
    if (
      (await tx.whatsapp_messages.count({
        where: { senderId: s.id, direction: 'in', createdAt: { gt: new Date(Date.now() - 60000) } },
      })) >= 60
    )
      return note('rate_limited')
    if (!s.identity && identity) {
      const bound = await tx.whatsapp_senders.updateMany({
        where: { id: s.id, active: true, identity: null },
        data: { identity },
      })
      if (!bound.count) throw Error('Sender mapping changed')
    }
    await tx.whatsapp_senders.updateMany({
      where: { id: s.id, OR: [{ lastInbound: null }, { lastInbound: { lt: new Date(time) } }] },
      data: { lastInbound: new Date(time) },
    })
    await tx.whatsapp_messages.create({
      data: {
        senderId: s.id,
        key,
        direction: 'in',
        metaId: m.id,
        contextId: m.context?.id,
        payload: seal({ text, image, at: time, action: choice ? 'choice' : undefined }),
      },
    })
    note('queued')
    return true
  })
}

export async function ingest(event: Event) {
  const outcomes = new Set<Outcome>()
  const note = (outcome: Outcome) => {
    outcomes.add(outcome)
    return undefined
  }
  const report = () => console.info('WhatsApp webhook outcomes:', [...outcomes].join(','))
  if (event?.object !== 'whatsapp_business_account') {
    note('other_object')
    report()
    return false
  }
  let queued = false
  const customer = notificationRoute()
  const orders = configured()
  for (const entry of event.entry || []) {
    for (const change of entry.changes || []) {
      const v = change.value
      if (change.field !== 'messages') {
        note('other_field')
        continue
      }
      const phone = v?.metadata?.phone_number_id
      if (customer && entry.id === customer.account && phone === customer.phone) {
        // The customer number is outbound only. Never forward incoming OTPs to the order parser.
        if (v.messages?.length) note('notifications_inbound')
        if (v.statuses?.length) note('notifications_status')
        for (const status of v.statuses || []) await recordTemplateStatus(status)
        continue
      }
      // Preserve retries for order events if an enabled order deployment is missing credentials.
      if (!orders && enabled()) throw Error('WhatsApp order configuration unavailable')
      if (!orders || entry.id !== process.env.WA_WABA_ID || phone !== process.env.WA_PHONE_ID) {
        if (!orders) note('orders_off')
        if (entry.id !== process.env.WA_WABA_ID) note('account_mismatch')
        if (phone !== process.env.WA_PHONE_ID) note('phone_mismatch')
        continue
      }
      if (v.statuses?.length) note('orders_status')
      for (const m of v.messages || []) {
        if (await receive(m, note)) queued = true
      }
      for (const s of v.statuses || []) {
        if (s.id && ['delivered', 'failed', 'read'].includes(s.status))
          await prisma.whatsapp_messages.updateMany({
            where: { metaId: s.id, direction: 'out', state: { in: ['sent', 'delivered'] } },
            data: { state: s.status },
          })
      }
    }
  }
  if (!outcomes.size) note('empty_change')
  report()
  return queued
}

type Destination = { recipient: string } | { to: string }

export async function sendReaction(destination: Destination, messageId: string, emoji: string) {
  await postMessage(
    destination,
    {
      type: 'reaction',
      reaction: { message_id: messageId, emoji },
    },
    2500,
  )
}

export async function send(destination: Destination, body: Envelope, quote?: string | null) {
  const choices = body.choices?.slice(0, 10)
  const buttons = choices && choices.length <= 3 && choices.every((c) => c.title.length <= 20)
  const message = choices?.length
    ? {
        type: 'interactive',
        interactive: {
          type: buttons ? 'button' : 'list',
          body: { text: body.text.slice(0, 1024) },
          action: buttons
            ? { buttons: choices.map((reply) => ({ type: 'reply', reply })) }
            : {
                button: 'Choose',
                sections: [{ rows: choices.map((c) => ({ ...c, title: c.title.slice(0, 24) })) }],
              },
        },
      }
    : { type: 'text', text: { body: body.text.slice(0, 4096) } }
  return postMessage(destination, message, 15000, quote)
}

// Graph error text can echo access tokens, recipient IDs and message content.
// Only log fixed descriptions and bounded numeric metadata, never the response.
function rejectionReason(error: { message?: unknown; error_data?: { details?: unknown } } | null) {
  const text = [error?.message, error?.error_data?.details].filter((v) => typeof v === 'string').join(' ')
  if (/access token|session has expired/i.test(text)) return 'access token'
  if (/unsupported post request|object .*does not exist/i.test(text)) return 'object inaccessible'
  if (/permission|access denied|not authorized/i.test(text)) return 'permission'
  if (/not registered/i.test(text)) return 'registration'
  if (/payment|billing|credit line/i.test(text)) return 'billing'
  if (/locked|restricted|disabled/i.test(text)) return 'account restriction'
  if (/allowed list|allowlist/i.test(text)) return 'recipient allowlist'
  if (/parameter|invalid value/i.test(text)) return 'parameter'
  return 'unknown'
}

function errorNumber(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 9999999 ? value : null
}

async function postMessage<T extends { type: string }>(
  destination: Destination,
  message: T,
  timeout: number,
  quote?: string | null,
): Promise<string> {
  const res = await fetch(
    'https://graph.facebook.com/' + process.env.WA_VERSION + '/' + process.env.WA_PHONE_ID + '/messages',
    {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + process.env.WA_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        ...destination,
        ...message,
        ...(quote ? { context: { message_id: quote } } : {}),
      }),
      signal: AbortSignal.timeout(timeout),
      redirect: 'error',
    },
  )
  if (!res.ok) {
    const error = (await res.json().catch(() => null))?.error
    const code = errorNumber(error?.code)
    console.warn('WhatsApp Graph API rejected message', {
      kind: message.type,
      quoted: Boolean(quote),
      status: res.status,
      code,
      subcode: errorNumber(error?.error_subcode),
      reason: rejectionReason(error),
      transient: typeof error?.is_transient === 'boolean' ? error.is_transient : null,
    })
    // Retry without a quote only on explicit rejection, never on a timeout.
    if (quote && res.status === 400 && (code === 131009 || code === 100))
      return postMessage(destination, message, timeout)
    throw Error('WhatsApp delivery failed')
  }
  const id = (await res.json()).messages?.[0]?.id
  if (!id) throw Error('Missing WhatsApp receipt')
  return String(id)
}
