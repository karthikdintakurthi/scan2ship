import { randomUUID } from 'node:crypto'
import type { Prisma, whatsapp_messages as Message, whatsapp_order_requests as Draft } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { CreditService } from '@/lib/credit-service'
import { react } from './feedback'
import { hash, open, reply, seal, type Envelope } from './meta'
import { downloadOrderImage, InvalidImage, supportedImage, type OrderImage } from './media'
import { extract, isAddress, missing, patch, quick, type Fields } from './fields'
import { applyRequirements, configurable, fieldNames } from './rules'
import { directAnswer, isPackingList, splitOrderInput, verifiedExtraction } from './order-input'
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

async function charge(
  tx: Prisma.TransactionClient,
  c: Context,
  id: string,
  feature: 'IMAGE_PROCESSING' | 'TEXT_PROCESSING',
) {
  const { clientId, userId } = c.s
  const cost = CreditService.getCreditCost(feature)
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
      feature,
      amount: cost,
      balance,
      description: (feature === 'IMAGE_PROCESSING' ? 'WhatsApp image ' : 'WhatsApp address ') + id,
    },
  })
  return true
}

export async function processInput(m: Message, c: Context) {
  const input = open<Envelope>(m.payload)
  let text = input.text.trim()
  const senderId = m.senderId
  const { clientId } = c.s
  const labels = fieldNames(c.rules)
  const where = { clientId, senderId }
  const answer = (body?: Envelope, id?: string) =>
    prisma.$transaction(async (tx) => {
      await finish(tx, m, id)
      if (body) await reply(tx, senderId, m.key, body, id)
    })
  const help =
    'Send one address per message as text, a photo or a screenshot (JPG or PNG, up to 5 MB). Reply to a question or include its WA reference. PENDING, STATUS, RESUME, CONFIRM, CANCEL or NEW. Support: ' +
    process.env.WA_SUPPORT
  if (!input.image && /^(help|hello|hi|hey|start)$/i.test(text)) return answer({ text: help })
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
  if (!input.image && /^pending$/i.test(text))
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
  if (!input.image && /^new$/i.test(text))
    return answer({ text: 'Start your next message with NEW followed by the new address.' })
  const cmd = !input.image && command.test(text) ? text.toUpperCase() : ''
  const parts = splitOrderInput(text.replace(/^new\s+/i, ''), c.rules)
  const addressText = parts.remaining
  const fresh =
    !id &&
    (!!input.image || /^new\s+/i.test(text) ||
      (isAddress(addressText) && !pending.some((p) => isPackingList(addressText, p.missing))) ||
      (!pending.length && !cmd && addressText.split(/\s+/).length >= 3 && /\d/.test(addressText)))
  let r = id ? await prisma.whatsapp_order_requests.findFirst({ where: { ...where, id } }) : null
  if (id && !r) return answer({ text: 'Request unavailable. Send PENDING to see your requests.' })
  if (!id && !fresh) {
    const candidates = pending.filter(
      (p) =>
        cmd ||
        [
          ...Object.keys(parts.fields),
          ...Object.keys(directAnswer(text, p.missing, c.rules) || quick(text, p.missing, c.options) || {}),
        ].some((k) => p.missing.includes(k)),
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
  // Only a scoped reply can attach an image to a draft. An unquoted photo
  // always starts a new request, even when another address is missing a PIN.
  const image: OrderImage | undefined = input.image ||
    (d._pendingImage && cmd === 'RESUME' ? JSON.parse(d._pendingImage) : undefined)
  const feature = image ? 'IMAGE_PROCESSING' : 'TEXT_PROCESSING'
  const imageFailure = async (message: string) => {
    await react(c, m.metaId, 'FAILED')
    return answer({
      text: message + ' No order was created. Send one clear address as a JPG, PNG (up to 5 MB) or text.',
    }, r?.id)
  }
  if (image && !supportedImage(image)) return imageFailure('Unsupported or invalid image.')
  applyRequirements(d, c.rules)
  const confirm =
    cmd === 'CONFIRM' && !!r && ['AWAITING_CONFIRMATION', 'POSSIBLE_DUPLICATE'].includes(r.status)
  const dashboard = m.direction === 'dashboard'
  const approved = dashboard && input.action === 'approve'
  let analysis = false
  let credits = false
  let changed: Fields = {}
  let supplied: Fields = {}
  if (dashboard && approved) {
    supplied = input.fields || {}
    changed = patch(supplied, c.options)
    delete d._review
    delete d._original
    delete d._pendingImage
  } else if (!cmd || d._original || d._pendingImage) {
    if (d._pendingImage && !image)
      return answer({ text: 'To process the pending image, send RESUME ' + requestId + ' or CANCEL ' + requestId }, requestId)
    const original = !input.image && !!(d._original || d._pendingImage)
    text = original ? d._original || '' : text.replace(/^new\s+/i, '')
    const parsed = original ? splitOrderInput(text, c.rules) : parts
    const remaining = parsed.remaining
    const unanswered = r?.missing.filter((k) => !(k in parsed.fields)) || []
    const simple =
      !image && r && !original && (!isAddress(remaining) || isPackingList(remaining, unanswered))
        ? directAnswer(remaining, unanswered, c.rules) || quick(remaining, unanswered, c.options)
        : null
    if (simple) {
      supplied = simple
      changed = patch(simple, c.options)
    } else if (remaining || image) {
      if (
        !r?.charged &&
        !(await CreditService.hasSufficientCredits(clientId, CreditService.getCreditCost(feature)))
      ) {
        credits = true
        d._original = text
        if (image) d._pendingImage = JSON.stringify(image)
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
          const photo = image ? { url: await downloadOrderImage(image), rules: c.rules } : undefined
          result = await extract(remaining, r?.missing || [], photo)
        } catch (e) {
          if (image && e instanceof InvalidImage) return imageFailure('Unsupported or invalid image.')
          if (m.attempts < 3) throw e
          if (image) return imageFailure('Could not load or read the image.')
          result = { data: {}, ambiguous: true, source: remaining }
          d._original = text
        }
        if (image) {
          const printed = result.printed
          const destination = patch(result.data, c.options)
          if (!printed || result.ambiguous || !['address', 'mobile', 'pincode', 'city', 'state'].some(k => destination[k]))
            return imageFailure('Could not identify a single readable address.')
          if (r && ['mobile', 'pincode'].some(k => d[k] && destination[k] && d[k] !== destination[k]))
            return imageFailure('This photo does not match the pending order. Send a new address separately.')
          if (printed.conflict || Object.entries(printed.fields).some(([k, v]) =>
            k in parsed.fields && v !== parsed.fields[k]))
            return imageFailure('The image and caption contain conflicting details.')
          parsed.fields = { ...printed.fields, ...parsed.fields }
          delete d._pendingImage
          d._source = 'image'
          if (r && !original) d._corrected = 'yes'
        }
        if (!result.ambiguous) {
          if (d._original) delete d._review
          delete d._original
        }
        supplied = verifiedExtraction(result.data, result.source)
        // Keep the legacy optional extraction path, but never treat a model
        // guess as proof, even if requirements tighten before booking.
        const extracted = { ...result.data }
        delete extracted.reference_number
        delete extracted.product_details
        for (const key of configurable) {
          if (c.rules[key]?.mode === 'mandatory' && !(key in supplied)) delete extracted[key]
        }
        changed = patch(extracted, c.options)
        if (result.ambiguous || (r && !original && isAddress(remaining) && !r.missing.includes('address')))
          d._review = 'Check the recipient and destination in Scan2Ship.'
        analysis = Object.values(changed).some(Boolean)
        if (!r && !analysis && !Object.keys(parsed.fields).length && !result.ambiguous) {
          await react(c, m.metaId, 'AWAITING_INFORMATION')
          return answer({ text: help })
        }
      }
    }
    if (!credits) {
      supplied = { ...supplied, ...parsed.fields }
      Object.assign(changed, patch(parsed.fields, c.options))
      if (parsed.conflict) d._review = 'Conflicting order details. Check this request in Scan2Ship.'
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
  const provided = new Set((d._provided || '').split(',').filter(Boolean))
  for (const key of configurable) {
    if (!(key in changed)) continue
    if (changed[key] && key in supplied) provided.add(key)
    else provided.delete(key)
    if (key === 'reference_number' || key === 'product_details') {
      if (supplied[key] && !changed[key]) d['_invalid_' + key] = 'yes'
      else delete d['_invalid_' + key]
    }
  }
  d._provided = [...provided].join(',')
  applyRequirements(d, c.rules)
  if (d.payment === 'prepaid') delete d.cod_amount
  if (d._review && d._original)
    d._review = 'Could not extract the address. Send RESUME ' + requestId + ' or review in Scan2Ship.'
  const needs = missing(d, c.config, c.options, c.rules)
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
    ...(d.reference_number ? [labels.reference_number + ': ' + d.reference_number] : []),
    ...(d.product_details ? [labels.product_details + ': ' + d.product_details] : []),
    ...['reseller_name', 'reseller_mobile'].filter((k) => d[k]).map((k) => labels[k] + ': ' + d[k]),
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
    if (d._invalid_reference_number)
      prompt.text += ' Use a reference of up to 80 letters, digits, dots, slashes, underscores or hyphens.'
    if (d._invalid_product_details) prompt.text += ' Send product details of up to 2,000 characters.'
    if (needs.length > 1 && needs.some((k) => k === 'reference_number' || k === 'product_details'))
      prompt.text +=
        '\nPut each label and value on its own line, e.g. ' +
        (needs.includes('reference_number')
          ? labels.reference_number + ': ORD-4582'
          : labels.product_details + ': Blue silk saree')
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
  // Interactive messages have a smaller body limit. Never hide the end of a
  // product list behind a truncated confirmation button.
  if (prompt.choices && (prefix + prompt.text).length > 1024) {
    delete prompt.choices
    if (status === 'AWAITING_CONFIRMATION' || status === 'POSSIBLE_DUPLICATE')
      prompt.text += '\nReply CONFIRM or CANCEL.'
  }
  if ((prefix + prompt.text).length > 4096) {
    status = 'NEEDS_REVIEW'
    prompt.text = 'This summary is too long for WhatsApp. Review the full order in Scan2Ship.'
  }
  await prisma.$transaction(async (tx) => {
    let charged = r?.charged || false
    if (analysis && !charged) {
      charged = await charge(tx, c, requestId, feature)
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
