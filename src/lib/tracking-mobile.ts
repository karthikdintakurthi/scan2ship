export const trackingPage = 'https://app.scan2ship.in/tracking'

export function isTrackingCode(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{3}$/.test(value)
}

export function isTrackingAwb(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._/-]{0,99}$/i.test(value)
    && !/^(pending|none|n\/?a|null|undefined|0+)$/i.test(value)
}

export function clientTrackingUrl(code: number) {
  if (!Number.isInteger(code) || code < 1000 || code > 9999) return null
  return `${trackingPage}/${code}`
}

// Accept pasted Indian numbers without truncating the national number.
export function trackingMobile(value: unknown) {
  if (typeof value !== 'string' || !/^\+?[\d\s().-]+$/.test(value.trim())) return ''
  const digits = value.replace(/\D/g, '').replace(/^(?:910?|0)(?=[6-9]\d{9}$)/, '')
  return /^[6-9]\d{9}$/.test(digits) ? digits : ''
}

// Both public order lists and live tracking must match the same stored formats.
export function trackingPhoneMatch(mobile: string) {
  const variants = [mobile, '0' + mobile, '91' + mobile, '+91' + mobile, '910' + mobile, '+910' + mobile, '+91 ' + mobile]
  return { OR: [{ mobile: { in: variants } }, { reseller_mobile: { in: variants } }] }
}

export type TrackingOrder = {
  id?: number
  tracking_status: string | null
  courier_service: string
  created_at: string
  tracking_id: string | null
  search_type: 'customer' | 'reseller'
}
export type TrackingGroup = { clientName: string; orders: TrackingOrder[] }

export function courierLink(courier: string, awb: string) {
  const name = courier.toLowerCase().replace(/[_ -]/g, '')
  if (name.includes('delhivery'))
    return 'https://www.delhivery.com/track-v2/package/' + encodeURIComponent(awb)
  if (name.startsWith('dtdc')) return 'https://www.dtdc.com/track-your-shipment/'
  if (name.includes('indiapost') || name.includes('speedpost')) return 'https://www.indiapost.gov.in/'
  return null
}
