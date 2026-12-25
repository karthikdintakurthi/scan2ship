import { randomUUID } from 'node:crypto'
import type { Prisma, whatsapp_messages as Message, whatsapp_order_requests as Draft } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { CreditService } from '@/lib/credit-service'
import { react } from './feedback'
import { hash, open, reply, seal, type Envelope } from './meta'
import { extract, isAddress, labels, missing, patch, quick, type Fields } from './fields'
import type { Context } from './context'

export const closed = ['COMPLETED', 'CANCELLED', 'EXPIRED', 'BOOKING', 'BOOKING_UNCONFIRMED']
export const week = 7 * 86400000
const title = (r: Draft) => r.id + ' · ' + (open<Fields>(r.details).name || 'Order').slice(0, 12)
const ref = /\bWA[A-F0-9]{12}\b/i
const command = /^(HELP|STATUS|CONFIRM|CANCEL|NEW|PENDING|RESUME)$/i

export async function finish(tx: Prisma.TransactionClient, m: Message, requestId?: string) {
  await tx.whatsapp_messages.update({
    where: { id: m.id, lease: m.lease, state: 'running' },
    data: { requestId, state: 'done', lease: null },
  })
}

async function charge(tx: Prisma.TransactionClient, c: Context, id: string) {
  const { clientId, userId } = c.s
  const cost = CreditService.getCreditCost('TEXT_PROCESSING')
  const wallet = await tx.client_credits.updateMany({
    where: { clientId, balance: { gte: cost } },
    data: { balance: { decrement: cost }, totalUsed: { increment: cost }, updatedAt: new Date() },
  })
  if (!wallet.count) return false
  const { balance } = await tx.client_credits.findUniqueOrThrow({ where: { clientId } })
  await tx.credit_transactions.create({
    data: {
      id: randomUUID(),
      clientId,
      userId,
      clientName: c.client.companyName,
      type: 'DEDUCT',
      feature: 'TEXT_PROCESSING',
      amount: cost,
      balance,
      description: 'WhatsApp address ' + id,
    },
  })
  return true
}

export async function processInput(m: Message, c: Context) {
  const input = open<Envelope>(m.payload)
  let text = input.text.trim()
  const senderId = m.senderId
  const { clientId } = c.s
  const where = { clientId, senderId }
  const answer = (body?: Envelope, id?: string) =>
    prisma.$transaction(async (tx) => {
      await finish(tx, m, id)
      if (body) await reply(tx, senderId, m.key, body, id)
    })
  const help =
    'Send one address per message. Reply to a question or include its WA reference. PENDING, STATUS, RESUME, CONFIRM, CANCEL or NEW. Support: ' +
    process.env.WA_SUPPORT
  if (/^(help|hello|hi|hey|start)$/i.test(text)) return answer({ text: help })
  const pending = await prisma.whatsapp_order_requests.findMany({
    where: { ...where, status: { notIn: closed }, expires: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
  })
  const choose = (list: Draft[], value?: string) =>
    answer({
      text:
        (value ? 'Which request is this for?' : 'Pending requests') +
        '\n' +
        list
          .slice(0, 10)
          .map((r) => title(r) + ' · ' + (r.missing.map((k) => labels[k]).join(', ') || r.status))
          .join('\n') +
        (list.length > 10 ? '\nMore in the Scan2Ship inbox.' : ''),
      pending: value,
      versions: list.slice(0, 10).map((r) => r.version),
      ids: list.slice(0, 10).map((r) => r.id),
      choices: list.slice(0, 10).map((r) => ({ id: 'SELECT:' + m.id + ':' + r.id, title: title(r) })),
    })
  if (/^pending$/i.test(text))
    return pending.length ? choose(pending) : answer({ text: 'No pending requests.' })

  let id = m.requestId || text.match(ref)?.[0].toUpperCase()
  let version = input.version
  const quoted = m.contextId
    ? await prisma.whatsapp_messages.findFirst({ where: { senderId, metaId: m.contextId, direction: 'out' } })
    : null
  if (m.contextId && !quoted) return answer({ text: 'Please send your reply with the WA request number.' })
  if (quoted?.requestId) {
    if (id && id !== quoted.requestId)
      return answer({ text: 'Those references differ. Please reply to the intended request.' })
    id = quoted.requestId
    version = open<Envelope>(quoted.payload).version
  }
  if (input.action === 'choice') {
    if (!quoted) return answer({ text: 'Please reply with the request number.' })
    const prompt = open<Envelope>(quoted.payload)
    if (!prompt.choices?.some((o) => o.id === text)) return answer()
    if (text.startsWith('SELECT:')) {
      id = text.split(':')[2]
      version = prompt.versions?.[prompt.ids?.indexOf(id) ?? -1]
      text = prompt.pending || 'RESUME'
    } else text = text.replace(/^ACT:/, '')
  } else if (quoted && !id) {
    const prompt = open<Envelope>(quoted.payload)
    if (prompt.ids?.length) {
      id = prompt.ids[Number(text) - 1]
      if (!id) return answer({ text: 'Please select a request from the list.' })
      version = prompt.versions?.[prompt.ids?.indexOf(id) ?? -1]
      text = prompt.pending || 'RESUME'
    }
  }
  text = text.replace(ref, '').trim()
  if (/^new$/i.test(text))
    return answer({ text: 'Start your next message with NEW followed by the new address.' })
  const cmd = command.test(text) ? text.toUpperCase() : ''
  const fresh =
    !id &&
    (/^new\s+/i.test(text) ||
      isAddress(text) ||
      (!pending.length && !cmd && text.split(/\s+/).length >= 3 && /\d/.test(text)))
  let r = id ? await prisma.whatsapp_order_requests.findFirst({ where: { ...where, id } }) : null
  if (id && !r) return answer({ text: 'Request unavailable. Send PENDING to see your requests.' })
  if (!id && !fresh) {
    const candidates = pending.filter(
      (p) => cmd || Object.keys(quick(text, p.missing, c.options) || {}).some((k) => p.missing.includes(k)),
    )
    if (candidates.length === 1) r = candidates[0]
    else if (pending.length === 1) r = pending[0]
    else if (pending.length) return choose(candidates.length ? candidates : pending, text)
    else return answer({ text: help })
  }
  // Preserve the intended request across retries. A late reply cannot approve a newer draft.
  if (r && (closed.includes(r.status) || cmd === 'STATUS' || r.expires.getTime() < Date.now())) {
    const status = !closed.includes(r.status) && r.expires.getTime() < Date.now() ? 'EXPIRED' : r.status
    return answer(
      {
        text:
          r.id +
          ' · ' +
          status +
          (r.orderId ? ' · Order #' + r.orderId : '') +
          (r.missing.length ? '\n' + r.missing.map((k) => labels[k]).join(', ') : ''),
      },
      r.id,
    )
  }
  if (
    r &&
    ((version !== undefined && r.version !== version) ||
      (!id && input.at && input.at + 1000 < r.createdAt.getTime()))
  )
    return answer({ text: title(r) + ' changed. Send RESUME ' + r.id + ' to see the latest details.' }, r.id)
  if (!r && cmd) return answer({ text: help })
  if (r && cmd === 'CANCEL') {
    const draft = r
    return prisma.$transaction(async (tx) => {
      await tx.whatsapp_order_requests.update({
        where: { id: draft.id, version: draft.version },
        data: { status: 'CANCELLED', version: { increment: 1 } },
      })
      await finish(tx, m, draft.id)
      await reply(
        tx,
        senderId,
        m.key,
        {
          text: '🚫 *Request cancelled*\n' + draft.id,
          feedback: 'CANCELLED',
          version: draft.version + 1,
        },
        draft.id,
      )
    })
  }
  const requestId = r?.id || 'WA' + hash(m.key).slice(0, 12).toUpperCase()
  const d: Fields = r ? open(r.details) : { ...c.defaults }
  const confirm =
    cmd === 'CONFIRM' && !!r && ['AWAITING_CONFIRMATION', 'POSSIBLE_DUPLICATE'].includes(r.status)
  const dashboard = m.direction === 'dashboard'
  const approved = dashboard && input.action === 'approve'
  let analysis = false
  let credits = false
  let changed: Fields = {}
  if (dashboard && approved) {
    changed = patch(input.fields || {}, c.options)
    delete d._review
    delete d._original
  } else if (!cmd || d._original) {
    text = d._original || text.replace(/^new\s+/i, '')
    const original = !!d._original
    const simple = r && !original ? quick(text, r.missing, c.options) : null
    if (simple) changed = patch(simple, c.options)
    else if (text) {
      if (
        !r?.charged &&
        !(await CreditService.hasSufficientCredits(clientId, CreditService.getCreditCost('TEXT_PROCESSING')))
      ) {
        credits = true
        d._original = text
      } else {
        if (
          r &&
          (await prisma.whatsapp_messages.count({ where: { requestId: r.id, direction: 'in' } })) >= 30
        ) {
          return answer(
            {
              text:
                r.id + ' · Please complete this request in Scan2Ship or contact ' + process.env.WA_SUPPORT,
            },
            r.id,
          )
        }
        if (fresh && m.attempts === 1) await react(c, m.metaId, 'PROCESSING')
        let result
        try {
          result = await extract(text, r?.missing || [])
        } catch (e) {
          if (m.attempts < 3) throw e
          result = { data: {}, ambiguous: true }
          d._original = text
        }
        if (!result.ambiguous) {
          if (d._original) delete d._review
          delete d._original
        }
        changed = patch(result.data, c.options)
        if (result.ambiguous || (r && !original && isAddress(text) && !r.missing.includes('address')))
          d._review = 'Check the recipient and destination in Scan2Ship.'
        analysis = Object.values(changed).some(Boolean)
        if (!r && !analysis && !result.ambiguous) {
          await react(c, m.metaId, 'AWAITING_INFORMATION')
          return answer({ text: help })
        }
      }
    }
  }
  if (r && !cmd && !dashboard && !credits && !d._review && !Object.keys(changed).length) {
    return answer(
      {
        text:
          title(r) +
          ' · I could not match that reply. ' +
          (r.missing.length
            ? 'Please provide ' + r.missing.map((k) => labels[k]).join(', ')
            : 'Send RESUME ' + r.id),
        version: r.version,
      },
      r.id,
    )
  }
  if (r && !dashboard && r.status === 'NEEDS_REVIEW' && !Object.keys(changed).length && !d._review)
    d._corrected = 'yes'
  if (
    !dashboard &&
    r &&
    Object.keys(changed).some((k) => d[k] && d[k] !== changed[k] && !r.missing.includes(k))
  )
    d._corrected = 'yes'
  Object.assign(d, changed)
  if (d.payment === 'prepaid') delete d.cod_amount
  if (d._review && d._original)
    d._review = 'Could not extract the address. Send RESUME ' + requestId + ' or review in Scan2Ship.'
  const needs = missing(d, c.config, c.options)
  const next = needs[0]
  const prompt: Envelope = { text: '', version: (r?.version || 0) + 1 }
  const prefix = requestId + ' · ' + (d.name || 'New order') + '\n'
  const selected = (k: 'pickup' | 'courier') => c.options[k].find((o) => o.id === d[k])?.label
  const summary = [
    d.mobile,
    d.address,
    d.city,
    d.state,
    d.pincode,
    selected('pickup'),
    selected('courier'),
    d.payment === 'cod' ? 'COD ₹' + d.cod_amount : 'Prepaid',
    d.weight + ' g',
    '₹' + d.package_value,
    d.total_items + ' item(s)',
    d.product_description,
  ].join(' · ')
  const courier = c.couriers.find((x) => x.code === d.courier)
  if (d.courier?.toLowerCase() === 'dtdc_api' && selected('pickup')) {
    const account = await prisma.dtdc_accounts.findFirst({
      where: { clientId, pickup: c.options.pickup.find((o) => o.id === d.pickup)!.value, enabled: true },
      select: { production: true },
    })
    if (account) {
      const mode = account.production ? 'live' : 'test'
      if (d._dtdc && d._dtdc !== mode) d._review = 'DTDC environment changed. Review in Scan2Ship.'
      d._dtdc = mode
    } else delete d._dtdc
  }
  let status = 'BOOKING'
  let reason = d._review
  if (d.courier?.toLowerCase() === 'dtdc_api' && selected('pickup') && !d._dtdc)
    reason = 'DTDC API is unavailable for this pickup. Select another pickup or courier.'
  if (!needs.length) {
    const unresolved = await prisma.whatsapp_order_requests.findMany({
      where: { clientId, status: 'BOOKING_UNCONFIRMED' },
      select: { details: true },
    })
    if (unresolved.some((row) => open<Fields>(row.details).mobile === d.mobile))
      reason = 'A previous booking for this mobile is unconfirmed. Contact support before booking again.'
  }
  if (d.payment === 'cod' && !c.s.settings.allowCod)
    reason = 'COD is disabled. Reply PREPAID or contact your administrator.'
  if (courier?.maxWeight && +d.weight > courier.maxWeight)
    reason = 'Weight exceeds the courier limit. Change weight or courier.'
  if (!c.options.pickup.length || !c.options.courier.length)
    reason = 'Ask your administrator to configure an available pickup and courier.'
  if (credits) {
    status = 'AWAITING_CREDITS'
    prompt.text = 'Recharge credits and send RESUME ' + requestId
  } else if (reason) {
    status = 'NEEDS_REVIEW'
    prompt.text = reason
  } else if (next) {
    status = 'AWAITING_INFORMATION'
    prompt.text =
      'Please provide ' + needs.map((k) => labels[k]).join(', ') + '. Reply here with one or more details.'
    if (next === 'pickup' || next === 'courier' || next === 'payment') {
      status = 'AWAITING_SELECTION'
      const choices =
        next === 'payment'
          ? [
              { id: 'prepaid', label: 'Prepaid' },
              { id: 'cod', label: 'COD' },
            ]
          : c.options[next]
      prompt.choices = choices.slice(0, 10).map((o) => ({ id: 'ACT:' + o.id, title: o.label.slice(0, 24) }))
    }
  } else {
    const similar = await prisma.orders.findFirst({
      where: { clientId, mobile: d.mobile, created_at: { gt: new Date(Date.now() - 86400000) } },
      select: { id: true },
    })
    const duplicate = similar && !(confirm && r?.status === 'POSSIBLE_DUPLICATE')
    if (
      duplicate &&
      approved &&
      (r?.status !== 'POSSIBLE_DUPLICATE' || open<Fields>(r.details).mobile !== d.mobile)
    ) {
      status = 'POSSIBLE_DUPLICATE'
      prompt.text = 'Recent order for this mobile. Review before booking again.\n' + summary
    } else if (
      !approved &&
      (duplicate ||
        (!confirm &&
          (!c.s.automatic ||
            !c.s.settings.automatic ||
            d._corrected ||
            cmd === 'RESUME' ||
            r?.status === 'FAILED')))
    ) {
      status = duplicate ? 'POSSIBLE_DUPLICATE' : 'AWAITING_CONFIRMATION'
      prompt.text =
        (duplicate
          ? 'Recent order for this mobile. Create another?\n'
          : 'Confirm these details before booking.\n') + summary
      prompt.choices = [
        { id: 'ACT:CONFIRM', title: 'Confirm' },
        { id: 'ACT:CANCEL', title: 'Cancel request' },
      ]
    }
  }
  await prisma.$transaction(async (tx) => {
    let charged = r?.charged || false
    if (analysis && !charged) {
      charged = await charge(tx, c, requestId)
      if (!charged) throw Error('Credit balance changed')
    }
    const data = {
      details: seal(d),
      status,
      missing: needs,
      expires: new Date(Date.now() + week),
      charged,
      version: prompt.version,
    }
    if (r)
      await tx.whatsapp_order_requests.update({ where: { ...where, id: r.id, version: r.version }, data })
    else await tx.whatsapp_order_requests.create({ data: { ...data, ...where, id: requestId } })
    await finish(tx, m, requestId)
    if (status === 'BOOKING') {
      await tx.whatsapp_messages.create({
        data: {
          senderId,
          requestId,
          direction: 'book',
          key: 'book:' + m.key,
          payload: seal({
            text: 'Book',
            version: prompt.version,
            action: approved || confirm ? 'approved' : 'auto',
          }),
        },
      })
    } else {
      await reply(
        tx,
        senderId,
        m.key,
        {
          ...prompt,
          text: prefix + prompt.text,
          feedback: status,
        },
        requestId,
      )
    }
  })
}
