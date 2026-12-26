// Accept pasted Indian numbers without truncating the national number.
export function trackingMobile(value: unknown) {
  if (typeof value !== 'string' || !/^\+?[\d\s().-]+$/.test(value.trim())) return ''
  const digits = value.replace(/\D/g, '').replace(/^(?:910?|0)(?=[6-9]\d{9}$)/, '')
  return /^[6-9]\d{9}$/.test(digits) ? digits : ''
}

export type TrackingOrder = {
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
