import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { metaReason, receiptId, type TemplateKind } from './customer-templates'

export type TemplateStatus = { id: string; status: string; errors?: { code?: number }[] }

// Both paths lock the same receipt before touching an alert. An early callback can
// arrive before the HTTP response, and a late "sent" must not undo delivery.
export function acceptTemplate(tx: Prisma.TransactionClient, id: string, kind: TemplateKind) {
  return tx.whatsapp_template_receipts.upsert({
    where: { id },
    create: { id, kind, state: 'accepted' },
    update: { kind },
    select: { state: true, reason: true },
  })
}

const previous: Record<string, string[]> = {
  sent: ['accepted'],
  failed: ['accepted', 'sent'],
  delivered: ['accepted', 'sent', 'failed'],
  read: ['accepted', 'sent', 'failed', 'delivered'],
}

export async function recordTemplateStatus(event: TemplateStatus) {
  const id = receiptId(event?.id)
  const state = event?.status
  if (!id || !Object.hasOwn(previous, state)) return
  const reason = state === 'failed' ? metaReason(event.errors?.[0]?.code) || 'meta_delivery_failed' : null
  const changed = await prisma.$transaction(async (tx) => {
    const receipt = await tx.whatsapp_template_receipts.upsert({
      where: { id },
      create: { id, state: 'accepted' },
      update: { updatedAt: new Date() },
      select: { kind: true },
    })
    const result = await tx.whatsapp_template_receipts.updateMany({
      where: { id, state: { in: previous[state] } },
      data: { state, reason },
    })
    if (!result.count) return false
    if (receipt.kind === 'shipment') {
      await tx.fast2sms_notifications.updateMany({
        where: { requestId: id, state: { in: previous[state] } },
        data: { state, reason },
      })
    }
    return true
  })
  if (changed && reason) console.warn('WhatsApp template delivery failed', { receipt: id, reason })
}
