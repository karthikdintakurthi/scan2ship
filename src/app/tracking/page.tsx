'use client'

import { useState } from 'react'

interface Order {
  clientName?: string
  tracking_status: string | null
  tracking_id?: string | null
  courier_service: string
  created_at: string
}

export default function TrackingPage() {
  const [reference, setReference] = useState('')
  const [mobile, setMobile] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [order, setOrder] = useState<Order | null>(null)

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault()
    
    if (!mobile.trim()) {
      setError('Please enter your mobile number')
      return
    }

    setLoading(true)
    setError('')
    setOrder(null)

    try {
      const response = await fetch('/api/tracking', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mobile: mobile.trim(), reference: reference.trim() }),
      })

      const data = await response.json()

      if (!response.ok) {
        throw new Error(data.error || 'Failed to fetch orders')
      }

      setOrder(data.data)
    } catch (err) {
      console.error('Tracking error:', err)
      setError(err instanceof Error ? err.message : 'Failed to fetch orders. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  const formatDate = (dateString: string) => {
    return new Date(dateString).toLocaleDateString('en-IN', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    })
  }

  const courier = order?.courier_service.toLowerCase() || ''
  const carrierUrl = courier === 'delhivery' && order?.tracking_id
    ? `https://www.delhivery.com/track-v2/package/${encodeURIComponent(order.tracking_id)}`
    : courier.startsWith('dtdc') ? 'https://www.dtdc.in/trace.asp'
    : courier === 'india_post' ? 'https://www.indiapost.gov.in/' : null

  return (
    <div className="min-h-screen bg-gray-50 py-8">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8">
        {/* Header */}
        <div className="text-center mb-8">
          <div className="flex items-center justify-center gap-4 mb-6">
            <img 
              src="/images/scan2ship.png" 
              alt="Scan2Ship Logo" 
              className="h-16 w-auto"
            />
            <div className="text-left">
              <h1 className="text-4xl font-bold text-gray-900 mb-1">
                Scan2Ship
              </h1>
              <p className="text-sm text-gray-500 font-medium">
                SaaS Logistics Platform
              </p>
            </div>
          </div>
          <h2 className="text-2xl font-semibold text-gray-800 mb-2">
            Track Your Orders
          </h2>
          <p className="text-gray-600">
            Enter your mobile number to check your latest order.
            <br />
            <span className="text-sm text-gray-500">
              Use the customer or reseller number. Add a full order reference or tracking number to track a specific order.
            </span>
          </p>
        </div>

        {/* Search Form */}
        <div className="bg-white rounded-lg shadow-md p-6 mb-8">
          <form onSubmit={handleSearch} className="flex flex-col sm:flex-row sm:items-end gap-4">
            <div className="flex-1">
              <label htmlFor="mobile" className="block text-sm font-medium text-gray-700 mb-2">
                Mobile Number
              </label>
              <div className="relative">
                <input
                  type="tel"
                  id="mobile"
                  required
                  value={mobile}
                  onChange={(e) => setMobile(e.target.value)}
                  placeholder="Enter your 10-digit mobile number"
                  className="w-full px-4 py-3 pl-10 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                  maxLength={10}
                />
                <span className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 text-lg">🔍</span>
              </div>
            </div>
            <div className="flex-1">
              <label htmlFor="reference" className="block text-sm font-medium text-gray-700 mb-2">Order reference or tracking number (optional)</label>
              <input id="reference" maxLength={128} value={reference} onChange={e => setReference(e.target.value)}
                className="w-full rounded-lg border border-gray-300 px-4 py-3 text-gray-900 focus:ring-2 focus:ring-blue-500" />
            </div>
            <div>
              <button
                type="submit"
                disabled={loading}
                className="w-full sm:w-auto px-8 py-3 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
              >
                {loading ? (
                  <>
                    <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white"></div>
                    Searching...
                  </>
                ) : (
                  <>
                    <span className="mr-1">🔍</span>
                    Track Orders
                  </>
                )}
              </button>
            </div>
          </form>

          {error && (
            <div className="mt-4 p-4 bg-red-50 border border-red-200 rounded-lg">
              <p className="text-red-600 text-sm">{error}</p>
            </div>
          )}
        </div>

        {order && (
          <section aria-live="polite" className="rounded-lg bg-white p-6 text-gray-900 shadow-md">
            <h2 className="text-xl font-semibold">{order.clientName ?? 'Latest order'}</h2>
            <p className="mt-1 text-sm text-gray-600">Ordered {formatDate(order.created_at)}</p>
            <dl className={`mt-5 grid gap-4 ${order.tracking_id === undefined ? 'sm:grid-cols-2' : 'sm:grid-cols-3'}`}>
              <div><dt className="text-sm text-gray-600">Status</dt><dd className="capitalize">{order.tracking_status || 'Pending'}</dd></div>
              <div><dt className="text-sm text-gray-600">Courier</dt><dd className="capitalize">{order.courier_service.replaceAll('_', ' ')}</dd></div>
              {order.tracking_id !== undefined && (
                <div><dt className="text-sm text-gray-600">Tracking number</dt><dd className="break-all">{order.tracking_id || 'Not assigned'}</dd></div>
              )}
            </dl>
            {carrierUrl && order.tracking_id && (
              <a href={carrierUrl} target="_blank" rel="noopener noreferrer"
                className="mt-5 inline-block rounded-lg bg-blue-50 px-4 py-2 font-medium text-blue-700 hover:bg-blue-100">
                Track with courier ↗
              </a>
            )}
          </section>
        )}
      </div>
    </div>
  )
}
