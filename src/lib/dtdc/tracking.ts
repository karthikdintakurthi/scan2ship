import type { dtdc_accounts } from '@prisma/client'
import { readCredentials } from './credentials'

export class TrackingError extends Error {
  constructor(message: string, readonly status = 502) { super(message) }
}

type Fields = Record<string, string | undefined>
type TrackingResult = {
  status?: string
  statusFlag?: boolean
  trackHeader?: Fields
  trackDetails?: Fields[]
}

// DTDC's domestic scan dates are DDMMYYYY with local HHMM or HH:MM:SS.
function dateTime(day?: string, time = '') {
  if (!day || !/^\d{8}$/.test(day)) return ''
  const digits = time.replaceAll(':', '').padStart(4, '0')
  const date = day.slice(4) + '-' + day.slice(2, 4) + '-' + day.slice(0, 2)
  const value = date + 'T' + digits.slice(0, 2) + ':' + digits.slice(2, 4) + ':' + (digits.slice(4, 6) || '00') + '+05:30'
  return Number.isFinite(Date.parse(value)) ? value : ''
}

export function normalizeTracking(result: TrackingResult, awb: string) {
  const h = result?.trackHeader
  if (result?.statusFlag !== true || result.status !== 'SUCCESS' || !h) {
    throw new TrackingError('No DTDC tracking data yet. Try again after the first scan.')
  }
  if (h.strShipmentNo !== awb || !h.strStatus?.trim()) throw new TrackingError('DTDC returned an unconfirmed shipment.')
  const scans = Array.isArray(result.trackDetails) ? result.trackDetails : []
  const events = scans.filter(s => s?.strAction || s?.strCode).map(s => ({
    status: s.strAction || s.strCode || '',
    status_description: s.strCode || '',
    location: [s.strOrigin, s.strDestination].filter(Boolean).join(' → '),
    remarks: s.sTrRemarks || s.strRemarks || '',
    timestamp: dateTime(s.strActionDate, s.strActionTime)
  })).reverse().sort((a, b) => b.timestamp.localeCompare(a.timestamp))
  const pickup = scans.find(s => s?.strCode === 'PCUP')
  const status = h.strStatus.trim()
  return {
    waybill: awb, status, status_description: h.strRemarks || '',
    current_status: status, current_status_description: h.strRemarks || '',
    current_location: events[0]?.location || '—',
    origin: h.strOrigin || '—', destination: h.strDestination || '—',
    pickup_date: dateTime(pickup?.strActionDate, pickup?.strActionTime),
    delivered_date: /^delivered$/i.test(status) ? dateTime(h.strStatusTransOn, h.strStatusTransTime) : '',
    expected_delivery_date: dateTime(h.strRevExpectedDeliveryDate || h.strExpectedDeliveryDate),
    tracking_events: events
  }
}

export async function trackDtdc(account: dtdc_accounts, awb: string) {
  const host = account.production ? 'https://blktracksvc.dtdc.com' : 'https://dtdcstagingapi.dtdc.com'
  const { trackingToken } = readCredentials(account)
  if (!trackingToken) {
    const environment = account.production ? 'Production' : 'Staging'
    throw new TrackingError(
      `Ask a super admin to add the DTDC tracking token for pickup “${account.pickup}” in Admin → DTDC API → ${environment}.`, 422
    )
  }
  const prefix = account.production ? '' : '/dtdc-tracking-api'
  const response = await fetch(host + prefix + '/dtdc-api/rest/JSONCnTrk/getTrackDetails', {
    method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json', 'x-access-token': trackingToken },
    body: JSON.stringify({ trkType: 'cnno', strcnno: awb, addtnlDtl: 'Y' })
  })
  if (response.status === 401 || response.status === 403) {
    throw new TrackingError('DTDC rejected the tracking token. Ask a super admin to update it.')
  }
  if (!response.ok) throw new TrackingError('DTDC tracking is temporarily unavailable.')
  return normalizeTracking(await response.json(), awb)
}
