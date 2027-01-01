import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto'
import type { NextRequest } from 'next/server'
import type { TrackingClient } from './tracking-client'
import { prisma } from '@/lib/prisma'
import { sendMetaTemplate, templateConfig } from './whatsapp/customer-templates'
import { acceptTemplate } from './whatsapp/template-receipts'
import { openKey } from '@/lib/fast2sms/credentials'
import { messageId as shipmentTemplate, sendTemplate } from '@/lib/fast2sms/template'
import { trackingCookie, sessionSeconds, trackingRememberDays, codeSeconds, cooldown, maxAttempts } from './tracking-otp-config'

function digest(...parts: string[]) {
  const secret = process.env.TRACKING_OTP_SECRET
  if (!secret || secret.trim().length < 32) throw Error('Tracking verification unavailable')
  return createHmac('sha256', secret).update(JSON.stringify(parts)).digest('hex')
}

export function trackingCookieName(client?: TrackingClient) {
  return client ? `${trackingCookie}-${client.code}` : trackingCookie
}

// The challenge and browser grant share a row keyed by the verified mobile
// and internal tenant ID. A renamed cookie cannot transfer a grant.
function trackingMobileHash(mobile: string, client?: TrackingClient) {
  return client ? digest('client-mobile', client.clientId, mobile) : digest('mobile', mobile)
}

function sessionFilter(request: NextRequest, mobile: string, client?: TrackingClient) {
  const token = request.cookies.get(trackingCookieName(client))?.value
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null
  return { mobileHash: trackingMobileHash(mobile, client), sessionHash: digest('session', mobile, token) }
}

export async function remainingTrackingSeconds(request: NextRequest, mobile: string, client?: TrackingClient) {
  const session = sessionFilter(request, mobile, client)
  if (!session) return 0
  const row = await prisma.tracking_otp.findFirst({
    where: { ...session, sessionExpires: { gt: new Date() } },
    select: { sessionExpires: true },
  })
  if (!row?.sessionExpires) return 0
  return Math.max(0, Math.ceil((row.sessionExpires.getTime() - Date.now()) / 1000))
}

export async function verifiedTrackingMobile(request: NextRequest, mobile: string, client?: TrackingClient) {
  return (await remainingTrackingSeconds(request, mobile, client)) > 0
}

export async function forgetTrackingMobile(request: NextRequest, mobile: string, client?: TrackingClient) {
  const where = sessionFilter(request, mobile, client)
  if (where)
    await prisma.tracking_otp.updateMany({ where, data: { sessionHash: null, sessionExpires: null } })
}

export class SendLimit extends Error {
  constructor(readonly seconds: number) {
    super('Too many requests')
  }
}

// Reserve the paid send before calling the provider. Concurrent Vercel invocations
// share these atomic counters. A denied request rolls back all its increments.
async function reserveSend(mobileHash: string, ip: string) {
  const limits = [
    { bucket: 'resend:' + mobileHash, max: 1, seconds: cooldown },
    { bucket: 'mobile:' + mobileHash, max: 4, seconds: 3600 },
    { bucket: 'ip:' + digest('ip', ip), max: 12, seconds: 600 },
    { bucket: 'all', max: 100, seconds: 3600 },
  ]
  await prisma.$transaction(async (tx) => {
    const now = new Date()
    for (const { bucket, max, seconds } of limits) {
      const key = 'tracking-otp:' + bucket
      await tx.rate_limits.deleteMany({ where: { key, expiresAt: { lte: now } } })
      const entry = await tx.rate_limits.upsert({
        where: { key },
        create: {
          id: randomUUID(),
          key,
          count: 1,
          windowStart: now,
          updatedAt: now,
          expiresAt: new Date(now.getTime() + seconds * 1000),
        },
        update: { count: { increment: 1 }, updatedAt: now },
      })
      if (entry.count > max)
        throw new SendLimit(Math.ceil((entry.expiresAt.getTime() - now.getTime()) / 1000))
    }
  })
}

async function otpSender(mobile: string) {
  const provider = process.env.TRACKING_OTP_PROVIDER?.trim() || 'fast2sms'
  if (provider === 'meta') {
    if (!templateConfig('otp')) throw Error('Tracking OTP template unavailable')
    return async (code: string) => {
      const result = await sendMetaTemplate({ kind: 'otp', mobile, code })
      if (result.state !== 'accepted' || !result.requestId) {
        // Rejections have no Meta ID. Count them without recording the recipient or code.
        await prisma.whatsapp_template_receipts.create({
          data: {
            id: 'attempt:' + randomUUID(),
            kind: 'otp',
            state: result.state === 'unknown' ? 'unknown' : 'rejected',
            reason: result.reason,
          },
        })
        throw Error('Tracking OTP delivery unavailable')
      }
      const receipt = await acceptTemplate(prisma, result.requestId, 'otp')
      if (receipt.state === 'failed') throw Error('Tracking OTP delivery failed')
    }
  }
  if (provider !== 'fast2sms') throw Error('Unknown OTP provider')
  const template = process.env.TRACKING_OTP_MESSAGE_ID?.trim()
  if (!template || !/^[1-9]\d{0,9}$/.test(template) || template === shipmentTemplate)
    throw Error('Tracking OTP template unavailable')
  // Reuse the saved credential independently of the shipment-alert switch.
  const settings = await prisma.fast2sms_settings.findUnique({
    where: { id: 1 },
    select: { credential: true },
  })
  if (!settings?.credential) throw Error('Tracking provider unavailable')
  const key = openKey(settings.credential)
  return async (code: string) => {
    const result = await sendTemplate(key, { message_id: template, numbers: mobile, variables_values: code })
    if (result.state !== 'accepted') throw Error('Tracking OTP delivery unavailable')
  }
}

export async function requestTrackingCode(mobile: string, ip: string, client?: TrackingClient) {
  const mobileHash = trackingMobileHash(mobile, client)
  const send = await otpSender(mobile)
  // Share paid-send quotas across all links, including the general page.
  await reserveSend(digest('mobile', mobile), ip)
  const now = new Date()
  await prisma.tracking_otp.deleteMany({
    where: { expiresAt: { lte: now }, OR: [{ sessionExpires: null }, { sessionExpires: { lte: now } }] },
  })
  const code = randomInt(1000000).toString().padStart(6, '0')
  const challenge = randomUUID()
  const data = {
    challenge,
    codeHash: digest('code', mobile, challenge, code),
    attempts: 0,
    expiresAt: new Date(now.getTime() + codeSeconds * 1000),
  }
  // No order lookup before verification. Responses never disclose order existence.
  await send(code)
  // Only an accepted resend replaces a code. Never revoke a verified browser on an unauthenticated send.
  await prisma.tracking_otp.upsert({ where: { mobileHash }, create: { mobileHash, ...data }, update: data })
  return { challenge, retryAfter: cooldown, expiresIn: codeSeconds }
}

export async function verifyTrackingCode(mobile: string, challenge: string, code: string, remember = false, client?: TrackingClient) {
  const days = remember ? trackingRememberDays() : 0
  const expiresIn = days ? days * 86400 : sessionSeconds
  const token = randomBytes(32).toString('hex')
  const current = {
    mobileHash: trackingMobileHash(mobile, client),
    challenge,
    expiresAt: { gt: new Date() },
    attempts: { lt: maxAttempts },
  }
  // Consume the code and issue the grant in one conditional write. A racing
  // verification, expired code, exhausted challenge or stale resend cannot win.
  const verified = await prisma.tracking_otp.updateMany({
    where: { ...current, codeHash: digest('code', mobile, challenge, code) },
    data: {
      codeHash: null,
      sessionHash: digest('session', mobile, token),
      sessionExpires: new Date(Date.now() + expiresIn * 1000),
    },
  })
  if (verified.count === 1) return { token, expiresIn }
  await prisma.tracking_otp.updateMany({
    where: { ...current, codeHash: { not: null } },
    data: { attempts: { increment: 1 } },
  })
  return null
}
