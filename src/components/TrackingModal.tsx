'use client'

import { useState, useEffect } from 'react'
import { courierLink } from '@/lib/tracking-mobile'
import { isDelhiveryCourier } from '@/lib/delhivery/courier'
import { isDtdcCourier } from '@/lib/dtdc/courier'
import { X, Package, MapPin, Clock, CheckCircle, AlertCircle, Truck } from 'lucide-react'

interface TrackingEvent {
  status: string
  status_description?: string
  location: string
  timestamp: string
  remarks?: string
}

interface TrackingData {
  waybill: string
  origin: string
  destination: string
  current_location: string
  current_status: string
  current_status_description?: string
  pickup_date: string
  delivered_date?: string
  expected_delivery_date?: string
  tracking_events: TrackingEvent[]
}

interface TrackingModalProps {
  isOpen: boolean
  onClose: () => void
  waybillNumber: string
  courierService: string
  orderId: number
  publicMobile?: string
  trackingCode?: string
  staff?: boolean
  onVerificationExpired?: () => void
}

export default function TrackingModal({
  isOpen, onClose, waybillNumber, courierService, orderId, publicMobile, trackingCode, staff = false, onVerificationExpired
}: TrackingModalProps) {
  const isDtdc = isDtdcCourier(courierService)
  const supported = isDtdc || isDelhiveryCourier(courierService)
  const [trackingData, setTrackingData] = useState<TrackingData | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [allowFallback, setAllowFallback] = useState(false)
  const isMobileLookup = publicMobile !== undefined
  const showHistory = !isMobileLookup || staff
  const fallbackUrl = isDtdc
    ? `https://www.dtdc.com/track-your-shipment/?awb=${encodeURIComponent(waybillNumber)}`
    : courierLink(courierService, waybillNumber)

  useEffect(() => {
    if (!isOpen || !waybillNumber || !supported) return
    const controller = new AbortController()
    const { signal } = controller

    async function fetchTrackingData() {
      setTrackingData(null)
      setLoading(true)
      setError(null)
      setAllowFallback(false)

      try {
        if (isMobileLookup) {
          const carrier = isDtdc ? 'dtdc' : 'delhivery'
          const endpoint = staff ? `/api/staff-tracking/${carrier}` : `/api/tracking/${carrier}/public`
          const token = staff ? localStorage.getItem('authToken') : null
          if (staff && !token) return onVerificationExpired?.()
          const response = await fetch(endpoint, {
            method: 'POST', signal,
            headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
            body: JSON.stringify({ orderId, mobile: publicMobile, trackingCode, awb: waybillNumber })
          })
          if (signal.aborted) return
          if (response.status === 401 || (staff && response.status === 403)) {
            onVerificationExpired?.()
            return
          }
          if (response.status === 429) {
            setError('Too many tracking requests. Please wait a moment and try again.')
            return
          }
          if (response.status === 400 || response.status === 404) {
            setError('Shipment details have changed. Please search for your orders again.')
            return
          }
          const result = await response.json()
          if (signal.aborted) return
          if (response.ok && result.success && result.data?.waybill === waybillNumber) {
            setTrackingData(result.data)
            return
          }
          throw new Error('Live tracking unavailable')
        }

        const token = localStorage.getItem('authToken')
        if (!token) {
          setError('Authentication token not found. Please log in again.')
          return
        }

        const endpoint = isDtdc
          ? '/api/tracking/dtdc?orderId=' + orderId
          : `/api/tracking/delhivery?waybill=${encodeURIComponent(waybillNumber)}&orderId=${orderId}`
        const response = await fetch(endpoint, {
          signal,
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          }
        })
        const result = await response.json()
        if (signal.aborted) return
        if (response.ok && result.success) {
          setTrackingData(result.data)
        } else {
          setError(result.error || 'Failed to fetch tracking data')
        }
      } catch {
        if (signal.aborted) return
        if (isMobileLookup) setAllowFallback(true)
        if (isMobileLookup && isDtdc && fallbackUrl) {
          // A same-tab redirect works even after an async check with popup blocking enabled.
          setError('Continue on DTDC to track this shipment.')
          window.location.assign(fallbackUrl)
          return
        }
        setError(isMobileLookup
          ? 'Live Delhivery updates are unavailable. Try again or track on Delhivery.'
          : 'Network error while fetching tracking data')
      } finally {
        if (!signal.aborted) setLoading(false)
      }
    }

    const timer = setTimeout(fetchTrackingData, 0)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [isOpen, waybillNumber, supported, isDtdc, orderId, publicMobile, trackingCode, staff, isMobileLookup, fallbackUrl, refresh, onVerificationExpired])

  const getStatusIcon = (status: string) => {
    const statusLower = status.toLowerCase()
    if (statusLower === 'delivered') return <CheckCircle className="w-5 h-5 text-green-500" />
    if (statusLower.includes('out for delivery') || statusLower.includes('in transit')) return <Truck className="w-5 h-5 text-blue-500" />
    if (statusLower.includes('picked up') || statusLower.includes('dispatched')) return <Package className="w-5 h-5 text-purple-500" />
    if (statusLower.includes('exception') || statusLower.includes('failed') || statusLower.includes('not delivered')) return <AlertCircle className="w-5 h-5 text-red-500" />
    return <Clock className="w-5 h-5 text-gray-500" />
  }

  const getStatusColor = (status: string) => {
    const statusLower = status.toLowerCase()
    if (statusLower === 'delivered') return 'text-green-600 bg-green-50'
    if (statusLower.includes('out for delivery') || statusLower.includes('in transit')) return 'text-blue-600 bg-blue-50'
    if (statusLower.includes('picked up') || statusLower.includes('dispatched')) return 'text-purple-600 bg-purple-50'
    if (statusLower.includes('exception') || statusLower.includes('failed') || statusLower.includes('not delivered')) return 'text-red-600 bg-red-50'
    return 'text-gray-600 bg-gray-50'
  }

  const formatDate = (dateString: string) => {
    if (!dateString) return '—'
    try {
      const localScan = !isDtdc && /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(dateString)
      const date = new Date(localScan ? dateString.replace(' ', 'T') + '+05:30' : dateString)
      if (Number.isNaN(date.getTime())) return '—'
      return date.toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      })
    } catch {
      return dateString
    }
  }

  if (!isOpen) return null

  return (
    <div role="dialog" aria-modal="true" aria-label="Package tracking" className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
      <div className="flex flex-col bg-white rounded-lg shadow-xl max-w-4xl w-full max-h-[90vh] overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between p-4 sm:p-6 border-b border-gray-200">
          <div className="flex items-center space-x-3">
            <Package className="w-6 h-6 text-blue-600" />
            <div>
              <h2 className="text-base sm:text-xl font-semibold text-gray-900">{isDtdc ? 'DTDC Package Tracking' : supported ? 'Delhivery Package Tracking' : 'Package Tracking'}</h2>
              <p className="break-all text-sm text-gray-600">Waybill: {waybillNumber}</p>
            </div>
          </div>
          <button
            onClick={onClose}
            aria-label="Close tracking"
            className="text-gray-400 hover:text-gray-600 transition-colors"
          >
            <X className="w-6 h-6" />
          </button>
        </div>

        {/* Content */}
        <div className="min-h-0 p-4 sm:p-6 overflow-y-auto break-words overscroll-contain">
          {loading && (
            <div className="flex items-center justify-center py-12">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
              <span className="ml-3 text-gray-600">Loading tracking data...</span>
            </div>
          )}

          {error && (
            <div className="bg-red-50 border border-red-200 rounded-lg p-4">
              <div className="flex items-center">
                <AlertCircle className="w-5 h-5 text-red-500 mr-2" />
                <span className="text-red-700">{error}</span>
              </div>
              <button
                onClick={() => setRefresh(value => value + 1)}
                className="mt-3 text-sm text-red-600 hover:text-red-800 underline"
              >
                Try again
              </button>
              {isMobileLookup && (isDtdc || allowFallback) && fallbackUrl && (
                <a href={fallbackUrl} target={isDtdc ? undefined : '_blank'} rel="noopener noreferrer" className="ml-4 text-sm text-blue-700 underline">
                  Track on {isDtdc ? 'DTDC' : 'Delhivery'}
                </a>
              )}
            </div>
          )}

          {trackingData && !loading && (
            <div className="space-y-4 sm:space-y-6">
              {/* Current Status */}
              <div className="bg-gray-50 rounded-lg p-4">
                <div className="flex flex-wrap gap-2 items-center justify-between mb-3">
                  <h3 className="text-lg font-medium text-gray-900">Current Status</h3>
                  <div className={`px-3 py-1 rounded-full text-sm font-medium ${getStatusColor(trackingData.current_status)}`}>
                    {trackingData.current_status}
                  </div>
                </div>
                {trackingData.current_status_description && <p className="text-gray-700 mb-2">{trackingData.current_status_description}</p>}
                <div className="flex items-center text-sm text-gray-600">
                  <MapPin className="w-4 h-4 mr-1" />
                  <span>{trackingData.current_location || '—'}</span>
                </div>
              </div>

              {/* Package Details */}
              <div className="grid grid-cols-2 gap-2 sm:gap-4 text-sm sm:text-base">
                <div className="min-w-0 bg-white border border-gray-200 rounded-lg p-3 sm:p-4">
                  <h4 className="font-medium text-gray-900 mb-2">Origin</h4>
                  <p className="text-gray-600">{trackingData.origin || '—'}</p>
                </div>
                <div className="min-w-0 bg-white border border-gray-200 rounded-lg p-3 sm:p-4">
                  <h4 className="font-medium text-gray-900 mb-2">Destination</h4>
                  <p className="text-gray-600">{trackingData.destination || '—'}</p>
                </div>
                <div className="min-w-0 bg-white border border-gray-200 rounded-lg p-3 sm:p-4">
                  <h4 className="font-medium text-gray-900 mb-2">Pickup Date</h4>
                  <p className="text-gray-600">{formatDate(trackingData.pickup_date)}</p>
                </div>
                {trackingData.expected_delivery_date && (
                  <div className="min-w-0 bg-white border border-gray-200 rounded-lg p-3 sm:p-4">
                    <h4 className="font-medium text-gray-900 mb-2">Expected Delivery</h4>
                    <p className="text-gray-600">{formatDate(trackingData.expected_delivery_date)}</p>
                  </div>
                )}
                {trackingData.delivered_date && (
                  <div className="min-w-0 bg-white border border-gray-200 rounded-lg p-3 sm:p-4">
                    <h4 className="font-medium text-gray-900 mb-2">Delivered Date</h4>
                    <p className="text-gray-600">{formatDate(trackingData.delivered_date)}</p>
                  </div>
                )}
              </div>

              {showHistory && (
                <div>
                  <h3 className="text-lg font-medium text-gray-900 mb-4">Tracking History</h3>
                  <div className="space-y-4">
                    {!trackingData.tracking_events.length && <p>No scan history available yet.</p>}
                    {trackingData.tracking_events.map((event, index) => (
                      <div key={index} className="flex items-start space-x-3">
                        <div className="flex-shrink-0 mt-1">
                          {getStatusIcon(event.status)}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex flex-wrap items-center justify-between gap-x-2">
                            <p className="text-sm font-medium text-gray-900">{event.status}</p>
                            <p className="text-xs text-gray-500">{formatDate(event.timestamp)}</p>
                          </div>
                          {event.status_description && <p className="text-sm text-gray-600 mt-1">{event.status_description}</p>}
                          <div className="flex items-center text-xs text-gray-500 mt-1">
                            <MapPin className="w-3 h-3 mr-1" />
                            <span>{event.location}</span>
                          </div>
                          {event.remarks && (
                            <p className="text-xs text-gray-500 mt-1 italic">{event.remarks}</p>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {!supported && !loading && (
            <div className="text-center py-12">
              <AlertCircle className="w-12 h-12 text-gray-400 mx-auto mb-4" />
              <h3 className="text-lg font-medium text-gray-900 mb-2">Tracking Not Available</h3>
              <p className="text-gray-600">
                In-app tracking is available for Delhivery and DTDC shipments.
              </p>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end space-x-3 p-4 sm:p-6 border-t border-gray-200 bg-gray-50">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500"
          >
            Close
          </button>
          {supported && (
            <button
              onClick={() => setRefresh(value => value + 1)}
              disabled={loading}
              className="px-4 py-2 text-sm font-medium text-white bg-blue-600 border border-transparent rounded-md hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500 disabled:opacity-50"
            >
              {loading ? 'Refreshing...' : 'Refresh'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
