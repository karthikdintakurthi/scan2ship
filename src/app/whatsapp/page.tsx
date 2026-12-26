'use client'

import { useEffect, useState, useCallback, useRef, FormEvent } from 'react'
import Link from 'next/link'
import { labels } from '@/lib/whatsapp/labels'
import { PRODUCT_DETAILS_MAX_LENGTH } from '@/lib/product-details'
import { MessageCircle, RefreshCw } from 'lucide-react'

type Option = { id: string; label: string }
type Inbox = {
  fieldLabels?: Record<string, string>
  orderingEnabled: boolean
  pickup: Option[]
  courier: Option[]
  requests: {
    id: string
    staffName: string
    orderId: number
    version: number
    status: string
    fields: Record<string, string>
    warning?: string
    missing: string[]
    updatedAt: string
  }[]
  history: { id: number; text: string; direction: string; state: string }[]
  failures: { id: number; direction: string; requestId: string }[]
}
const input = 'block mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900'
const primary =
  'rounded-lg px-4 py-2 bg-emerald-700 hover:bg-emerald-800 text-sm font-semibold text-white disabled:opacity-50'
const secondary =
  'rounded-lg px-3 py-2 text-sm font-medium bg-white border border-slate-300 hover:bg-slate-50 disabled:opacity-50'
const panel = 'rounded-xl border border-slate-200 bg-white p-5 shadow-sm space-y-4'
const status = (s: string) => s.replaceAll('_', ' ').toLowerCase()
function Select({
  name,
  items,
  value,
  empty,
}: {
  name: string
  items: Option[]
  value?: string
  empty: string
}) {
  return (
    <select className={input} name={name} defaultValue={value || ''}>
      <option value="">{empty}</option>
      {items.map((o) => (
        <option key={o.id} value={o.id}>
          {o.label}
        </option>
      ))}
    </select>
  )
}
async function api(path: string, body?: object) {
  const res = await fetch('/api/whatsapp' + path, {
    cache: 'no-store',
    headers: {
      Authorization: 'Bearer ' + localStorage.getItem('authToken'),
      'Content-Type': 'application/json',
    },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  })
  const result = await res.json()
  if (!res.ok) throw Error(result.error || 'Unable to load WhatsApp orders')
  return result
}
export default function WhatsAppPage() {
  const [data, setData] = useState<Inbox>()
  const [selected, setSelected] = useState('')
  const [page, setPage] = useState(1)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  const load = useCallback(async () => {
    const active = ++generation.current
    try {
      const result = await api('?page=' + page + '&id=' + encodeURIComponent(selected))
      if (active === generation.current) setData(result)
    } catch (e) {
      setNotice((e as Error).message)
    }
  }, [selected, page])
  useEffect(() => {
    void load()
    const t = setInterval(load, 10000)
    return () => clearInterval(t)
  }, [load])
  async function act(action: string, body: object = {}) {
    setBusy(true)
    try {
      await api('', { action, ...body })
      setNotice('Queued. The inbox refreshes automatically.')
      await load()
    } catch (e) {
      setNotice((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  function approve(e: FormEvent<HTMLFormElement>, id: string) {
    e.preventDefault()
    if (!window.confirm('Create this order and submit any configured courier booking?')) return
    void act('approve', {
      id,
      version: current?.version,
      fields: Object.fromEntries(new FormData(e.currentTarget)),
    })
  }
  const current = data?.requests.find((r) => r.id === selected)
  return (
    <main className="mx-auto max-w-6xl px-4 py-10 text-slate-900 space-y-5 text-sm">
      <header className="flex flex-wrap gap-3 items-center">
        <MessageCircle className="text-emerald-700" size={30} />
        <h1 className="text-2xl font-bold flex-1">WhatsApp orders</h1>
        <button className={secondary} onClick={() => void load()} aria-label="Refresh">
          <RefreshCw size={18} />
        </button>
      </header>
      {notice && (
        <div role="status" className="rounded-lg p-3 bg-blue-50 text-blue-900">
          {notice}
        </div>
      )}
      {data && !data.orderingEnabled && (
        <p className="p-3 bg-amber-50">WhatsApp ordering is disabled for this account.</p>
      )}
      {data && (
        <>
          {data.failures.map((f) => (
            <div key={f.id} className="p-3 bg-amber-50">
              Failed {f.direction === 'in' ? 'import' : 'reply'} #{f.id} {f.requestId}{' '}
              <button
                disabled={busy}
                className={secondary}
                onClick={() => void act('retryMessage', { id: f.id })}
              >
                Retry
              </button>
            </div>
          ))}
          <div className="grid gap-5 md:grid-cols-[320px_1fr] items-start">
            <section className={panel}>
              <h2 className="text-lg font-semibold">Requests</h2>
              {!data.requests.length && <p>Forward one address from a linked number to get started.</p>}
              <div className="divide-y max-h-[62vh] overflow-auto">
                {data.requests.map((r) => (
                  <button
                    key={r.id}
                    onClick={() => {
                      setData({ ...data, history: [] })
                      setSelected(r.id)
                      setNotice('')
                    }}
                    className={
                      'block w-full text-left p-3 rounded-lg hover:bg-slate-50 ' +
                      (selected === r.id ? 'bg-emerald-50' : '')
                    }
                  >
                    <strong className="block truncate">{r.fields.name || 'New request'}</strong>
                    <span className="text-xs text-slate-600">
                      {r.id} · {r.staffName}
                    </span>
                    <span
                      className={'block capitalize ' + (r.orderId ? 'text-emerald-700' : 'text-amber-800')}
                    >
                      {status(r.status)}
                    </span>
                  </button>
                ))}
              </div>
              <div className="flex justify-between">
                <button className={secondary} disabled={page === 1} onClick={() => setPage(page - 1)}>
                  Previous
                </button>
                <button
                  className={secondary}
                  disabled={data.requests.length < 30}
                  onClick={() => setPage(page + 1)}
                >
                  Next
                </button>
              </div>
            </section>
            <section className={panel}>
              {!current ? (
                <p>Select a request to see its conversation and order details.</p>
              ) : (
                <>
                  <h2 className="font-semibold text-lg">
                    {current.id} · {status(current.status)}
                  </h2>
                  <div className="bg-slate-50 p-4 rounded-lg max-h-80 space-y-3 overflow-auto">
                    {data.history.map((m) => (
                      <div
                        key={m.id}
                        className={
                          'max-w-[88%] p-3 rounded-xl whitespace-pre-wrap break-words ' +
                          (m.direction === 'out' ? 'ml-auto bg-emerald-100' : 'bg-white')
                        }
                      >
                        <div className="text-xs mb-1 text-slate-500">
                          {m.direction === 'out' ? 'Scan2Ship' : m.direction === 'in' ? 'Staff' : 'Dashboard'}{' '}
                          · {status(m.state)}
                        </div>
                        {m.text}
                      </div>
                    ))}
                  </div>
                  {current.orderId && (
                    <Link href="/view-orders" className="text-emerald-700 underline">
                      Order #{current.orderId} · View orders and print
                    </Link>
                  )}
                  {current.warning && <p className="text-amber-800">{current.warning}</p>}
                  {current.status === 'BOOKING_UNCONFIRMED' && (
                    <p>Check the courier record with support. Do not book again.</p>
                  )}
                  {!['CANCELLED', 'EXPIRED', 'BOOKING', 'BOOKING_UNCONFIRMED', 'COMPLETED'].includes(
                    current.status,
                  ) && (
                    <form
                      key={current.id + current.version}
                      onSubmit={(e) => approve(e, current.id)}
                      className="space-y-4"
                    >
                      {current.status === 'POSSIBLE_DUPLICATE' && (
                        <p className="text-red-700">
                          Possible duplicate. Check recent orders before approving another shipment.
                        </p>
                      )}
                      <div className="grid gap-3 sm:grid-cols-2">
                        {Object.entries(data.fieldLabels || labels).map(([k, label]) => (
                          <label
                            key={k}
                            className={current.missing.includes(k) ? 'text-amber-800 font-semibold' : ''}
                          >
                            {label}
                            {k === 'pickup' || k === 'courier' ? (
                              <Select name={k} items={data[k]} value={current.fields[k]} empty="Select" />
                            ) : k === 'payment' ? (
                              <Select
                                name={k}
                                items={[
                                  { id: 'prepaid', label: 'Prepaid' },
                                  { id: 'cod', label: 'COD' },
                                ]}
                                value={current.fields[k]}
                                empty="Select"
                              />
                            ) : k === 'product_details' ? (
                              <textarea
                                className={input}
                                name={k}
                                rows={3}
                                maxLength={PRODUCT_DETAILS_MAX_LENGTH}
                                defaultValue={current.fields[k]}
                              />
                            ) : (
                              <input className={input} name={k} defaultValue={current.fields[k]} />
                            )}
                          </label>
                        ))}
                      </div>
                      <div className="flex flex-wrap gap-3">
                        <button className={primary} disabled={busy}>
                          Approve and create
                        </button>
                        <button
                          type="button"
                          className={secondary}
                          disabled={busy}
                          onClick={() => void act('resume', { id: current.id, version: current.version })}
                        >
                          Resume
                        </button>
                        <button
                          type="button"
                          className="text-red-700"
                          disabled={busy}
                          onClick={() =>
                            window.confirm('Cancel this pending request?') &&
                            void act('cancel', { id: current.id, version: current.version })
                          }
                        >
                          Cancel request
                        </button>
                      </div>
                    </form>
                  )}
                </>
              )}
            </section>
          </div>
        </>
      )}
    </main>
  )
}
