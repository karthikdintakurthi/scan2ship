'use client'

import { useEffect, useState } from 'react'
import { Package, RefreshCw } from 'lucide-react'
import { courierLink } from '@/lib/tracking-mobile'

type Shipment = {
  awb: string
  courier: string | null
  status: string
  stored?: boolean
  pickup?: string
  expected?: string
  delivered?: string
  events: { status: string; timestamp: string | null }[]
}

function localTime(value: string) {
  return new Date(value).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' })
}

export default function ShipmentTracking({ trackingCode, awb }: { trackingCode: string; awb: string }) {
  const [shipment, setShipment] = useState<Shipment | null>(null)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const loading = !shipment && !error

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      setShipment(null)
      setError('')
      try {
        const response = await fetch('/api/tracking/shipment', {
          method: 'POST', cache: 'no-store', credentials: 'omit', signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ trackingCode, awb }),
        })
        const data = await response.json()
        if (signal.aborted) return
        if (response.status === 404) return setError('Shipment unavailable. Check your tracking link.')
        if (response.status === 429) return setError('Please wait a few minutes before refreshing.')
        if (!response.ok || data?.awb !== awb) throw Error()
        setShipment(data)
      } catch {
        if (!signal.aborted) setError('Tracking is temporarily unavailable. Please try again.')
      }
    }
    void load()
    return () => controller.abort()
  }, [trackingCode, awb, refresh])

  const external = shipment?.courier && courierLink(shipment.courier, awb)
  return (
    <main className="min-h-screen bg-slate-50 px-4 py-10 text-slate-900">
      <section className="mx-auto max-w-xl rounded-2xl border border-slate-200 bg-white shadow-sm">
        <header className="flex items-center justify-between gap-3 border-b p-5">
          <h1 className="flex items-center gap-2 text-xl font-semibold">
            <Package aria-hidden className="text-blue-700" /> Track shipment
          </h1>
          <button type="button" onClick={() => setRefresh(n => n + 1)} disabled={loading}
            className="flex items-center gap-2 rounded-lg p-2 text-sm font-medium text-blue-700 hover:bg-blue-50">
            <RefreshCw size={16} aria-hidden className={loading ? 'animate-spin' : ''} /> Refresh
          </button>
        </header>
        {loading && <p className="p-6" role="status">Checking shipment status…</p>}
        {error && <p className="p-6 text-red-700" role="alert">{error}</p>}
        {shipment && (
          <div className="space-y-6 p-6">
            <div>
              <p className="break-all text-sm text-slate-600">{shipment.courier && shipment.courier + ' · '}AWB {awb}</p>
              <h2 className="mt-1 text-2xl font-semibold text-blue-800">{shipment.status}</h2>
              {shipment.stored && <p className="mt-1 text-sm text-slate-600">Last saved status</p>}
              {shipment.pickup && <p className="mt-2">Picked up {localTime(shipment.pickup)}</p>}
              {shipment.delivered ? <p>Delivered {localTime(shipment.delivered)}</p>
                : shipment.expected && <p>Expected delivery {localTime(shipment.expected)}</p>}
            </div>
            <div>
              <h2 className="mb-4 font-semibold">Tracking history</h2>
              {!shipment.events.length && <p className="text-sm text-slate-600">No scans available yet.</p>}
              <ol className="ml-1 border-l border-blue-200">
                {shipment.events.map((event, index) => (
                  <li key={index} className="relative pl-5 pb-5 last:pb-0">
                    <span className="absolute -left-1.5 top-1.5 h-3 w-3 rounded-full bg-blue-600" />
                    <p className="font-medium">{event.status}</p>
                    {event.timestamp && <time className="text-sm text-slate-600" dateTime={event.timestamp}>{localTime(event.timestamp)}</time>}
                  </li>
                ))}
              </ol>
            </div>
            {external && shipment.stored && (
              <a className="inline-block font-medium text-blue-700 underline" href={external} rel="noopener noreferrer" target="_blank">
                Track on {shipment.courier} ↗
              </a>
            )}
          </div>
        )}
      </section>
    </main>
  )
}
