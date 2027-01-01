'use client'

import { trackingMobile, courierLink, type TrackingGroup } from '@/lib/tracking-mobile'
import { sessionSeconds } from '@/lib/tracking-otp-config'
import { useCallback, useEffect, useState } from 'react'
import { StaffTrackingLink } from '@/components/TrackingLink'
import TrackingModal from '@/components/TrackingModal'
import { isDelhiveryCourier } from '@/lib/delhivery/courier'
import { isDtdcCourier } from '@/lib/dtdc/courier'
import VerificationForm from './VerificationForm'

// Distinguish identical masks within this page without exposing a client identifier.
function labelMerchants(groups: TrackingGroup[]) {
  const counts = new Map<string, number>()
  for (const { clientName } of groups) counts.set(clientName, (counts.get(clientName) ?? 0) + 1)
  return groups.map((group, index) =>
    counts.get(group.clientName) === 1
      ? group
      : { ...group, clientName: `${group.clientName} (${index + 1})` },
  )
}

type TrackingProps = {
  requireOtp: boolean
  rememberDays: number
  staff?: boolean
  trackingCode?: string
}

export default function TrackingForm({ requireOtp, rememberDays, trackingCode, staff = false }: TrackingProps) {
  const [verifiedUntil, setVerifiedUntil] = useState(0)
  const [remembered, setRemembered] = useState(false)
  const [mobile, setMobile] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [groups, setGroups] = useState<TrackingGroup[]>([])
  const [selected, setSelected] = useState<number | null>(null)
  const [more, setMore] = useState(false)
  const [page, setPage] = useState(1)
  const [trackedOrder, setTrackedOrder] = useState<{
    orderId: number
    waybillNumber: string
    courierService: string
  } | null>(null)
  const merchant = selected === null ? null : groups[selected]
  const clear = useCallback(() => {
    setTrackedOrder(null)
    setGroups([])
    setPage(1)
    setSelected(null)
    setMore(false)
    setError('')
  }, [])

  const expireVerification = useCallback(() => {
    setVerifiedUntil(0)
    clear()
    setError(staff ? 'Access expired. Sign in again to track orders.' : 'Verification expired. Request a new code to see your shipments.')
  }, [clear, staff])

  useEffect(() => {
    if (!verifiedUntil) return
    const timeout = window.setTimeout(() => {
      if (!remembered) return expireVerification()
      // Hide an unattended order list without revoking the browser's longer grant.
      setVerifiedUntil(0)
      setMobile('')
      clear()
    }, Math.max(0, verifiedUntil - Date.now()))
    return () => window.clearTimeout(timeout)
  }, [verifiedUntil, remembered, expireVerification, clear])

  const search = async (target = 1, deadline = verifiedUntil) => {
    const number = trackingMobile(mobile)
    if (!number) {
      clear()
      setError('Enter a valid 10-digit mobile number.')
      return
    }

    setLoading(true)
    if (target === 1 && page === 1) clear()
    else setError('')

    try {
      const token = staff ? localStorage.getItem('authToken') : null
      if (staff && !token) return expireVerification()
      const response = await fetch(staff ? '/api/staff-tracking' : '/api/tracking', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token && { Authorization: `Bearer ${token}` }),
        },
        cache: 'no-store',
        body: JSON.stringify({ mobile: number, trackingCode, view: 'orders', page: target === 1 ? undefined : target }),
      })

      const data = await response.json().catch(() => null)

      if (staff && (response.status === 401 || response.status === 403)) return expireVerification()
      if (requireOtp && (data?.code === 'OTP_REQUIRED' || Date.now() >= deadline)) {
        setVerifiedUntil(0)
        clear()
        setError('Verify your mobile number again to see your shipments.')
        return
      }
      if (!response.ok) {
        throw new Error(data?.error || 'Unable to retrieve orders. Please try again.')
      }

      const orders = data?.data?.orders
      const matches: TrackingGroup[] = trackingCode
        ? (Array.isArray(orders) && orders.length
            ? [{ clientName: 'Your shipments', orders }]
            : [])
        : data?.data?.ordersByClient
      if (!Array.isArray(matches) || !matches.length)
        throw new Error('No orders found for this mobile number.')
      setPage(target)
      setTrackedOrder(null)
      setGroups(labelMerchants(matches))
      setSelected(matches.length === 1 ? 0 : null)
      setMore(Boolean(data.data.more))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch orders. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  async function changeNumber() {
    setLoading(true)
    clear()
    try {
      const response = await fetch('/api/tracking/otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'forget', trackingCode, mobile: trackingMobile(mobile) }),
      })
      if (!response.ok) throw Error()
      setVerifiedUntil(0)
      setMobile('')
    } catch {
      setError('Unable to end this verification session. Please try again.')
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
      minute: '2-digit',
    })
  }

  return (
    <div className="min-h-screen bg-gray-50 py-8">
      <div className="max-w-2xl mx-auto px-4 sm:px-6 lg:px-8">
        {/* Header */}
        <div className="text-center mb-8">
          <div className="flex items-center justify-center gap-4 mb-6">
            <img src="/images/scan2ship.png" alt="Scan2Ship Logo" className="h-16 w-auto" />
            <div className="text-left">
              <h1 className="text-4xl font-bold text-gray-900 mb-1">Scan2Ship</h1>
              <p className="text-sm text-gray-500 font-medium">SaaS Logistics Platform</p>
            </div>
          </div>
          <h2 className="text-2xl font-semibold text-gray-800 mb-2">{staff ? 'Staff Tracking' : 'Track Your Orders'}</h2>
          {!requireOtp && (
            <p className="text-gray-600">
              {staff
                ? 'Enter a customer or reseller mobile number to find all matching shipments for your client.'
                : 'Enter the customer or reseller mobile number to find your shipments.'}
            </p>
          )}
          {staff && <StaffTrackingLink />}
        </div>

        {/* Search Form */}
        <div className="bg-white rounded-lg shadow-md p-6 mb-8">
          {requireOtp && !verifiedUntil ? (
            <VerificationForm
              trackingCode={trackingCode}
              mobile={mobile}
              rememberDays={rememberDays}
              changeMobile={(value) => {
                setMobile(value)
                clear()
              }}
              onVerified={(seconds) => {
                // Keep the display window short, even for a 30-day browser cookie.
                const deadline = Date.now() + Math.min(seconds, sessionSeconds) * 1000
                setRemembered(seconds > sessionSeconds)
                setVerifiedUntil(deadline)
                void search(1, deadline)
              }}
              onError={setError}
            />
          ) : requireOtp ? (
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="flex-1 text-gray-800">
                Verified <strong>+91 {trackingMobile(mobile)}</strong>
                {remembered && <span className="block text-xs text-gray-600">Remembered on this browser</span>}
              </span>
              <button
                type="button"
                className="text-blue-700 font-medium"
                disabled={loading}
                onClick={() => void changeNumber()}
              >
                {remembered ? 'Forget this device' : 'Change number'}
              </button>
              <button
                type="button"
                className="text-white bg-blue-600 rounded-lg px-4 py-2"
                disabled={loading}
                onClick={() => void search()}
              >
                {loading ? 'Searching…' : 'Refresh orders'}
              </button>
            </div>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void search()
              }}
              className="flex flex-col sm:flex-row sm:items-end gap-4"
            >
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
                    onChange={(e) => {
                      setMobile(e.target.value)
                      clear()
                    }}
                    placeholder={staff ? 'Enter a 10-digit mobile number' : 'Enter your 10-digit mobile number'}
                    className="w-full px-4 py-3 pl-10 text-gray-900 bg-white border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                    autoComplete={staff ? 'off' : 'tel'}
                    disabled={loading}
                  />
                  <span className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 text-lg">
                    🔍
                  </span>
                </div>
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
          )}

          {error && (
            <div role="alert" className="mt-4 p-4 bg-red-50 border border-red-200 rounded-lg">
              <p className="text-red-600 text-sm">{error}</p>
            </div>
          )}
        </div>

        <div aria-live="polite" className="space-y-4 text-gray-900">
          {(page > 1 || more) && (
            <nav aria-label="Shipment pages" className="flex justify-between items-center text-sm">
              <button
                type="button"
                disabled={loading || page === 1}
                onClick={() => void search(page - 1)}
                className="text-blue-700 disabled:text-gray-400"
              >
                ← Newer shipments
              </button>
              <span>Page {page}</span>
              <button
                type="button"
                disabled={loading || !more}
                onClick={() => void search(page + 1)}
                className="text-blue-700 disabled:text-gray-400"
              >
                Older shipments →
              </button>
            </nav>
          )}
          {groups.length > 0 && !merchant && (
            <section className="rounded-xl bg-white shadow-sm border border-gray-200">
              <h2 className="px-5 py-4 text-lg font-semibold">Choose a merchant</h2>
              {groups.map((group, index) => (
                <button
                  key={index}
                  type="button"
                  onClick={() => setSelected(index)}
                  className="w-full border-t px-5 py-4 text-left flex justify-between items-center gap-3 hover:bg-blue-50"
                >
                  <span className="font-medium">{group.clientName}</span>
                  <span className="shrink-0 text-sm text-blue-700">
                    {group.orders.length} {group.orders.length === 1 ? 'order' : 'orders'} →
                  </span>
                </button>
              ))}
            </section>
          )}
          {merchant && (
            <section>
              <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
                <h2 className="text-xl font-semibold">{merchant.clientName}</h2>
                {groups.length > 1 && (
                  <button
                    type="button"
                    className="font-medium text-blue-700 hover:underline"
                    onClick={() => setSelected(null)}
                  >
                    Change merchant
                  </button>
                )}
              </div>
              <ol className="space-y-3">
                {merchant.orders.map((order, index) => {
                  const awb = order.tracking_id
                  const href = awb && courierLink(order.courier_service, awb)
                  const orderId = order.id
                  const openTracking = awb && orderId && (isDtdcCourier(order.courier_service) || isDelhiveryCourier(order.courier_service))
                    ? () => setTrackedOrder({ orderId, waybillNumber: awb, courierService: order.courier_service })
                    : null
                  return (
                    <li key={index} className="rounded-xl bg-white p-5 border border-gray-200 shadow-sm">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <h3 className="font-semibold capitalize">
                            {order.courier_service.replaceAll('_', ' ')}
                          </h3>
                          <p className="mt-1 text-gray-600 text-sm">
                            {formatDate(order.created_at)} ·{' '}
                            {order.search_type === 'reseller' ? 'Reseller' : 'Customer'}
                          </p>
                        </div>
                        <span className="capitalize rounded-full text-sm font-medium bg-blue-50 text-blue-800 px-3 py-1">
                          {order.tracking_status?.replaceAll('_', ' ') || 'Pending'}
                        </span>
                      </div>
                      <div className="mt-4 pt-4 border-t border-gray-100 flex items-center flex-wrap gap-3 justify-between">
                        <p className="text-sm text-gray-600">
                          {awb ? (
                            <>
                              Tracking ID{' '}
                              {openTracking ? (
                                <button type="button" onClick={openTracking} className="font-semibold text-blue-700 underline break-all">
                                  {awb}
                                </button>
                              ) : (
                                <strong className="select-all text-gray-900 break-all">{awb}</strong>
                              )}
                            </>
                          ) : (
                            'Tracking ID pending'
                          )}
                        </p>
                        {openTracking ? (
                          <button
                            type="button"
                            onClick={openTracking}
                            className="rounded-lg px-4 py-2 text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700"
                          >
                            Track Shipment
                          </button>
                        ) : href && (
                          <a
                            href={href}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="rounded-lg px-4 py-2 text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700"
                          >
                            Track shipment ↗
                          </a>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ol>
            </section>
          )}
        </div>
        {trackedOrder && (
          <TrackingModal
            {...trackedOrder}
            isOpen
            trackingCode={trackingCode}
            publicMobile={trackingMobile(mobile)}
            staff={staff}
            onClose={() => setTrackedOrder(null)}
            onVerificationExpired={expireVerification}
          />
        )}
      </div>
    </div>
  )
}
