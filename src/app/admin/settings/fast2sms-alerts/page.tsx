'use client'

import Link from 'next/link'
import { useEffect, useState, type FormEvent } from 'react'
import { ArrowLeft, RefreshCw, Search } from 'lucide-react'
import { useAuth } from '@/contexts/AuthContext'
import { alertStatuses, parseAlertFilters } from '@/lib/fast2sms/history'
import { authenticatedGet } from '@/lib/api-client'

type Alert = {
  orderId: number
  clientId: string
  createdAt: string
  state: string
  requestId: string | null
  reason: string | null
}
type Client = { id: string; companyName: string }
type HistoryPage = { alerts: Alert[]; next: number | null; clients?: Client[] }

const input =
  'mt-1 block h-10 w-full min-w-0 rounded-md border border-gray-300 bg-white px-3 text-sm font-normal text-gray-900 focus:border-blue-600 focus:ring-1 focus:ring-blue-600'

const button =
  'inline-flex items-center gap-2 rounded-md border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-800 hover:bg-gray-50 disabled:opacity-50'
const colors: Record<string, string> = {
  accepted: 'bg-emerald-50 text-emerald-800',
  failed: 'bg-red-50 text-red-800',
  delivered: 'bg-emerald-50 text-emerald-800',
  read: 'bg-emerald-50 text-emerald-800',
  rejected: 'bg-red-50 text-red-800',
  unknown: 'bg-amber-50 text-amber-800',
  queued: 'bg-blue-50 text-blue-800',
  sending: 'bg-blue-50 text-blue-800',
}

export default function Fast2SmsAlertsPage() {
  const { currentUser } = useAuth()
  if (currentUser?.role !== 'master_admin')
    return <p className="p-6 text-gray-700">Master admin access required.</p>
  return <AlertHistory key={currentUser.id} />
}

function AlertHistory() {
  const [query, setQuery] = useState('')
  const [validation, setValidation] = useState('')
  const [clients, setClients] = useState<Client[]>([])
  const [cursors, setCursors] = useState<number[]>([])
  const [data, setData] = useState<HistoryPage>()
  const [error, setError] = useState(false)

  const clientNames = new Map(clients.map((client) => [client.id, client.companyName]))

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const params = new URLSearchParams()
    for (const [name, value] of new FormData(event.currentTarget)) {
      if (typeof value === 'string' && value.trim()) params.set(name, value.trim())
    }
    const filters = parseAlertFilters(params)
    if (filters.error) {
      setValidation(filters.error)
      return
    }
    setValidation('')
    setQuery(params.toString())
    setCursors([])
  }

  function clear() {
    setQuery('')
    setValidation('')
    setCursors([])
  }

  useEffect(() => {
    let current = true
    setData(undefined)
    setError(false)
    const after = cursors.at(-1)
    const url =
      '/api/admin/fast2sms?view=alerts' + (query ? '&' + query : '') + (after ? '&after=' + after : '')
    authenticatedGet(url)
      .then(async (response) => {
        if (!response.ok) throw Error()
        const page: HistoryPage = await response.json()
        if (!current) return
        if (page.clients) setClients(page.clients)
        setData(page)
      })
      .catch(() => {
        if (current) setError(true)
      })
    return () => {
      current = false
    }
  }, [cursors, query])

  return (
    <div className="space-y-5 px-4 sm:px-0">
      <Link
        href="/admin/settings#fast2sms"
        className="inline-flex items-center gap-2 text-sm font-medium text-blue-700 hover:underline"
      >
        <ArrowLeft size={16} /> Back to tracking settings
      </Link>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold text-gray-900">WhatsApp alert history</h1>
        <button className={button} disabled={!data && !error} onClick={() => setCursors([])}>
          <RefreshCw size={15} /> Refresh
        </button>
      </header>
      <p className="text-sm text-gray-600">
        Accepted means the provider received the request. Meta delivery updates appear here.
        Check Fast2SMS delivery in its delivery report.
      </p>
      <form
        aria-label="Filter alerts"
        onSubmit={search}
        onReset={clear}
        className="grid grid-cols-1 gap-4 rounded-lg border border-gray-200 bg-white p-5 text-sm font-medium text-gray-700 shadow-sm sm:grid-cols-2 lg:grid-cols-5"
      >
        <label className="min-w-0">
          Order ID
          <input
            className={input}
            type="search"
            inputMode="numeric"
            name="orderId"
            placeholder="e.g. #228000"
          />
        </label>
        <label className="min-w-0">
          Client
          <select className={input} name="clientId">
            <option value="">All clients</option>
            {clients.map((client) => (
              <option key={client.id} value={client.id}>
                {client.companyName || client.id}
              </option>
            ))}
          </select>
        </label>
        <label className="min-w-0">
          Status
          <select className={input} name="status">
            <option value="">All statuses</option>
            {alertStatuses.map((state) => (
              <option key={state} value={state}>
                {state[0].toUpperCase() + state.slice(1)}
              </option>
            ))}
          </select>
        </label>
        <label className="min-w-0">
          From (IST)
          <input className={input} type="date" name="from" />
        </label>
        <label className="min-w-0">
          To (IST)
          <input className={input} type="date" name="to" />
        </label>
        <div className="col-span-full flex flex-wrap items-center gap-3">
          <button
            type="submit"
            className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-white hover:bg-blue-800"
          >
            <Search size={15} /> Search
          </button>
          <button type="reset" className={button}>
            Clear filters
          </button>
          {validation && (
            <p role="alert" className="text-red-700">
              {validation}
            </p>
          )}
        </div>
      </form>
      <section
        aria-label="Tracking alerts"
        className="overflow-hidden rounded-lg border border-gray-200 bg-white text-sm text-gray-700 shadow-sm"
      >
        {error ? (
          <p role="alert" className="p-6 text-red-700">
            Unable to load alerts. Refresh to try again.
          </p>
        ) : !data ? (
          <p role="status" className="p-6">
            Loading alerts…
          </p>
        ) : !data.alerts.length ? (
          <p className="p-6">{query ? 'No alerts match these filters.' : 'No tracking alerts yet.'}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead className="bg-gray-50 text-gray-600">
                <tr>
                  {['Order', 'Client', 'Created (IST)', 'Status', 'Request ID or reason'].map((label) => (
                    <th key={label} scope="col" className="whitespace-nowrap px-5 py-3 font-medium">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {data.alerts.map((alert) => (
                  <tr key={alert.orderId}>
                    <th scope="row" className="whitespace-nowrap px-5 py-3 font-medium text-gray-900">
                      #{alert.orderId}
                    </th>
                    <td className="min-w-40 max-w-64 break-words px-5 py-3">
                      {clientNames.get(alert.clientId) || alert.clientId}
                    </td>
                    <td className="whitespace-nowrap px-5 py-3">
                      <time dateTime={alert.createdAt}>
                        {new Date(alert.createdAt).toLocaleString('en-IN', {
                          timeZone: 'Asia/Kolkata',
                          dateStyle: 'medium',
                          timeStyle: 'short',
                        })}
                      </time>
                    </td>
                    <td className="px-5 py-3">
                      <span
                        className={
                          'rounded-full px-2 py-1 text-xs font-medium capitalize ' +
                          (colors[alert.state] || 'bg-gray-100 text-gray-700')
                        }
                      >
                        {alert.state}
                      </span>
                    </td>
                    <td className="min-w-48 break-all px-5 py-3">
                      {alert.reason && <div>{alert.reason.replaceAll('_', ' ')}</div>}
                      {alert.requestId && <div className="font-mono text-xs">{alert.requestId}</div>}
                      {!alert.reason && !alert.requestId && '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {(cursors.length > 0 || data?.next) && (
          <nav
            aria-label="Alert pages"
            className="flex items-center justify-between border-t border-gray-200 px-5 py-3"
          >
            <button
              className={button}
              disabled={!cursors.length}
              onClick={() => setCursors(cursors.slice(0, -1))}
            >
              Previous
            </button>
            <span>Page {cursors.length + 1}</span>
            <button
              className={button}
              disabled={!data?.next}
              onClick={() => data?.next && setCursors([...cursors, data.next])}
            >
              Next
            </button>
          </nav>
        )}
      </section>
    </div>
  )
}
