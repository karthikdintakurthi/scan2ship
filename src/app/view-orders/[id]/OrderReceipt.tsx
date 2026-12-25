'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { ArrowLeft, Download, Package } from 'lucide-react'
import { authenticatedFetch } from '@/lib/api-client'
import { useAuth } from '@/contexts/AuthContext'

type Order = {
  id: number
  reference_number: string
  name: string
  mobile: string
  address: string
  city: string
  state: string
  pincode: string
  courier_service: string
  pickup_location: string
  tracking_id?: string
  delhivery_waybill_number?: string
  is_cod: boolean
  cod_amount?: number
  total_items: number
  weight: number
}

async function downloadLabel(id: number, signal: AbortSignal) {
  const res = await authenticatedFetch('/api/orders/' + id + '/waybill', { cache: 'no-store', signal })
  if (!res.ok || !res.headers.get('content-type')?.startsWith('text/html')) throw Error('Label unavailable')
  // The universal label is a standalone printable document. Never insert
  // order-supplied markup into the signed-in page or run scripts in the file.
  const { default: purify } = await import('isomorphic-dompurify')
  const html = purify.sanitize(await res.text(), {
    WHOLE_DOCUMENT: true,
    ALLOWED_TAGS: [
      'html',
      'head',
      'title',
      'style',
      'body',
      'div',
      'span',
      'p',
      'br',
      'strong',
      'img',
      'h1',
      'h2',
      'h3',
    ],
    ALLOWED_ATTR: ['class', 'style', 'src', 'alt', 'height', 'width'],
  })
  if (signal.aborted) return
  const policy = "default-src 'none'; img-src data: https:; style-src 'unsafe-inline'"
  const head =
    '<head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + policy + '">'
  const file = new Blob(['<!doctype html>', html.replace('<head>', head)], { type: 'text/html' })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(file)
  link.download = 'scan2ship-waybill-' + id + '.html'
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(link.href), 60000)
}

export default function OrderReceipt({ id, download }: { id: number; download: boolean }) {
  const { currentUser } = useAuth()
  // Do not retain an order across account switches.
  return (
    <Receipt
      key={JSON.stringify([currentUser?.clientId, currentUser?.id, id, download])}
      id={id}
      download={download}
    />
  )
}

function Receipt({ id, download }: { id: number; download: boolean }) {
  const [order, setOrder] = useState<Order>()
  const [error, setError] = useState('')
  const [state, setState] = useState<'idle' | 'loading' | 'started' | 'failed'>('idle')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      const res = await authenticatedFetch('/api/orders/' + id, { cache: 'no-store', signal })
      if (!res.ok) throw Error('Order unavailable')
      const data: Order = await res.json()
      if (data.id !== id) throw Error('Order unavailable')
      if (!signal.aborted) setOrder(data)
    }
    load().catch(() => {
      if (!signal.aborted)
        setError('Unable to open this order. Check that you signed in to the correct Scan2Ship account.')
    })
    return () => controller.abort()
  }, [id])

  useEffect(() => {
    if (!order || (!download && !attempt)) return
    const controller = new AbortController()
    setState('loading')
    downloadLabel(order.id, controller.signal).then(
      () => {
        if (!controller.signal.aborted) setState('started')
      },
      () => {
        if (!controller.signal.aborted) setState('failed')
      },
    )
    return () => controller.abort()
  }, [order, download, attempt])

  const tracking = order?.tracking_id || order?.delhivery_waybill_number
  return (
    <div className="mx-auto max-w-xl px-4 py-10 text-slate-900">
      <Link className="inline-flex items-center gap-2 text-sm font-medium text-blue-700" href="/view-orders">
        <ArrowLeft size={16} /> View orders
      </Link>
      <section className="mt-5 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <header className="flex items-center gap-3 border-b border-slate-200 px-6 py-5">
          <Package className="text-blue-700" />
          <h1 className="text-xl font-semibold">Order #{id}</h1>
        </header>
        {!order ? (
          <p className="p-6" role="status">
            {error || 'Loading order…'}
          </p>
        ) : (
          <div className="space-y-5 break-words p-6">
            <div>
              <h2 className="text-lg font-semibold">{order.name}</h2>
              <p className="mt-1 text-sm leading-6 text-slate-600">
                {[order.address, order.city, order.state, order.pincode].filter(Boolean).join(', ')}
                <br />
                {order.mobile}
              </p>
            </div>
            <dl className="divide-y divide-slate-100 text-sm">
              {[
                ['Reference', order.reference_number],
                ['Courier', order.courier_service?.replaceAll('_', ' ')],
                ['Tracking', tracking && tracking !== 'null' ? tracking : 'Pending'],
                ['Pickup', order.pickup_location],
                ['Payment', order.is_cod ? 'COD ₹' + order.cod_amount : 'Prepaid'],
                ['Package', order.total_items + ' item(s) · ' + order.weight + ' g'],
              ].map(([key, value]) => (
                <div key={key} className="grid grid-cols-3 gap-3 py-3">
                  <dt className="text-slate-500">{key}</dt>
                  <dd className="col-span-2 text-right font-medium">{value || '—'}</dd>
                </div>
              ))}
            </dl>
            <button
              type="button"
              disabled={state === 'loading'}
              onClick={() => setAttempt((n) => n + 1)}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-blue-700 px-4 py-3 font-medium text-white hover:bg-blue-800 disabled:opacity-60"
            >
              <Download size={18} /> {state === 'loading' ? 'Preparing waybill…' : 'Download waybill'}
            </button>
            <p role="status" className="text-sm text-slate-600">
              {state === 'failed'
                ? 'Download failed. Please try again.'
                : state === 'started'
                  ? 'Download requested. If it did not start, tap Download waybill again.'
                  : 'Open the downloaded HTML file to print or save as PDF.'}
            </p>
          </div>
        )}
      </section>
    </div>
  )
}
