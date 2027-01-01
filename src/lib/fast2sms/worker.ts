import { prisma } from '@/lib/prisma'
import { sendMetaTemplate } from '@/lib/whatsapp/customer-templates'
import { acceptTemplate } from '@/lib/whatsapp/template-receipts'
import { openKey } from './credentials'
import { sendTracking, trackingMessage, type Result } from './template'

type Job = { orderId: number; clientId: string; generation: string; attempts: number }

// Persist "sending" before contacting the provider. A second cron cannot claim this row.
// Do not hold a database transaction open while waiting for the provider.
async function claim() {
  const rows = await prisma.$queryRaw<Job[]>`
    WITH candidate AS (
      SELECT "orderId" FROM fast2sms_notifications
      WHERE state = 'queued' AND "dueAt" <= (now() AT TIME ZONE 'UTC')
      ORDER BY "dueAt", "orderId" LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE fast2sms_notifications n
    SET state = 'sending', attempts = attempts + 1, "updatedAt" = now() AT TIME ZONE 'UTC'
    FROM candidate c WHERE n."orderId" = c."orderId"
    RETURNING n."orderId", n."clientId", n.generation, n.attempts
  `
  return rows[0]
}

async function dispatch(job: Job): Promise<Result> {
  const { orderId, clientId, generation } = job
  const order = await prisma.orders.findFirst({
    where: { id: orderId, clientId, clients: { isActive: true } },
    select: {
      mobile: true,
      reseller_name: true,
      courier_service: true,
      tracking_id: true,
      delhivery_waybill_number: true,
      tracking_status: true,
      delhivery_api_status: true,
      clients: { select: { companyName: true, trackingCode: true } },
    },
  })
  if (
    !order ||
    /cancel|returned|delivered/i.test(order.tracking_status || '') ||
    /cancel|unconfirmed|failed/i.test(order.delhivery_api_status || '')
  )
    return { state: 'skipped', reason: 'inactive_shipment' }

  const code = order.courier_service.trim().toLowerCase()
  if (code === 'dtdc_api') {
    const live = await prisma.dtdc_bookings.findFirst({
      where: { orderId, awb: order.tracking_id, account: { clientId, production: true } },
      select: { id: true },
    })
    if (!live) return { state: 'skipped', reason: 'non_live_booking' }
  }
  const service = await prisma.courier_services.findFirst({
    where: { clientId, code: { equals: code, mode: 'insensitive' } },
    select: { name: true },
  })
  const message = trackingMessage(order, service?.name)
  if (!message) return { state: 'skipped', reason: 'invalid_shipment' }
  const config = await prisma.fast2sms_settings.findFirst({
    where: { id: 1, enabled: true, generation },
    select: { credential: true, provider: true },
  })
  if (config?.provider === 'meta') {
    // trackingMessage has already normalized the customer number and removed pipes from labels.
    return sendMetaTemplate({ kind: 'shipment', mobile: message.numbers, fields: message.variables_values.split('|') })
  }
  if (config?.provider !== 'fast2sms' || !config.credential) return { state: 'skipped', reason: 'disabled' }
  return sendTracking(openKey(config.credential), message)
}

async function processOne() {
  const job = await claim()
  if (!job) return false
  let result: Result
  try {
    result = await dispatch(job)
  } catch {
    result = { state: 'unknown', reason: 'worker_error' }
  }
  if (result.state === 'queued' && job.attempts >= 3) result.state = 'rejected'
  const where = { orderId: job.orderId, state: 'sending', attempts: job.attempts }
  const requestId = result.requestId
  if (result.state === 'accepted' && requestId?.startsWith('meta:')) {
    await prisma.$transaction(async tx => {
      const receipt = await acceptTemplate(tx, requestId, 'shipment')
      await tx.fast2sms_notifications.updateMany({ where, data: { requestId, ...receipt } })
    })
    return true
  }
  await prisma.fast2sms_notifications.updateMany({
    where,
    data: {
      state: result.state,
      reason: result.reason ?? null,
      requestId: result.requestId,
      ...(result.state === 'queued' && { dueAt: new Date(Date.now() + job.attempts * 60000) }),
    },
  })
  return true
}

export async function processTrackingNotifications() {
  // The OTP and alert senders share receipt retention even when alerts are paused.
  await prisma.whatsapp_template_receipts.deleteMany({
    where: { createdAt: { lt: new Date(Date.now() - 30 * 86400000) } },
  })
  // A crash after acceptance is indistinguishable from a lost response. Require review instead of resending.
  await prisma.fast2sms_notifications.updateMany({
    where: { state: 'sending', updatedAt: { lt: new Date(Date.now() - 180000) } },
    data: { state: 'unknown', reason: 'interrupted' },
  })
  // Compare in one snapshot, including when another admin disables then re-enables.
  await prisma.$executeRaw`
    UPDATE fast2sms_notifications n
    SET state = 'skipped', reason = 'disabled', "updatedAt" = now() AT TIME ZONE 'UTC'
    WHERE n.state = 'queued' AND NOT EXISTS (
      SELECT 1 FROM fast2sms_settings s WHERE s.id = 1 AND s.enabled AND s.generation = n.generation
    )
  `
  if (!(await prisma.fast2sms_settings.count({ where: { id: 1, enabled: true } }))) return
  const deadline = Date.now() + 40000
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let i = 0; i < 50 && Date.now() < deadline; i++) {
        if (!(await processOne())) return
      }
    }),
  )
}
