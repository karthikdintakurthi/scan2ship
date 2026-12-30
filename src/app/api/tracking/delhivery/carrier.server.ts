import 'server-only'
import { getDelhiveryApiKey } from '@/lib/pickup-location-config'

type Scan = { Scan?: string; ScannedLocation?: string; ScanDateTime?: string; Instructions?: string; StatusCode?: string }
type Shipment = {
  AWB?: string | number
  Status?: { Status?: string; StatusLocation?: string; Instructions?: string }
  Origin?: string
  Destination?: string
  PickUpDate?: string
  DeliveryDate?: string
  ExpectedDeliveryDate?: string
  Scans?: { ScanDetail?: Scan }[]
}

export async function trackDelhiveryOrder(clientId: string, pickup: string, waybill: string) {
  const key = await getDelhiveryApiKey(pickup, clientId)
  if (!key) return { error: 'Check Delhivery configuration for this pickup.', status: 400 } as const

  const params = new URLSearchParams({ waybill })
  const response = await fetch(`https://track.delhivery.com/api/v1/packages/json/?${params}`, {
    headers: { Authorization: `Token ${key}`, Accept: 'application/json' },
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15000)
  })
  if (!response.ok) return { error: 'Delhivery tracking is unavailable.', status: 502 } as const

  const result: { ShipmentData?: { Shipment?: Shipment }[] } = await response.json()
  const shipment = Array.isArray(result?.ShipmentData)
    ? result.ShipmentData.find(item => item?.Shipment?.AWB != null && String(item.Shipment.AWB) === waybill)?.Shipment
    : undefined
  if (!shipment) return { error: 'Tracking number not returned by carrier', status: 404 } as const

  // Never forward arbitrary carrier objects or reflected credentials.
  const text = (value: unknown) => typeof value === 'string' && !value.includes(key) ? value.trim() : ''
  const events = (Array.isArray(shipment.Scans) ? shipment.Scans : []).flatMap(entry => {
    const scan = entry?.ScanDetail
    const status = text(scan?.Scan)
    if (!status) return []
    return [{
      status,
      status_description: text(scan?.Instructions),
      location: text(scan?.ScannedLocation),
      timestamp: text(scan?.ScanDateTime),
      remarks: text(scan?.StatusCode)
    }]
  }).sort((a, b) => (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0))

  const status = text(shipment.Status?.Status) || events[0]?.status
  if (!status) return { error: 'No tracking updates available yet.', status: 404 } as const
  const description = text(shipment.Status?.Instructions)
  return { data: {
    waybill,
    status,
    status_description: description,
    current_status: status,
    current_status_description: description,
    current_location: text(shipment.Status?.StatusLocation) || events[0]?.location || '',
    origin: text(shipment.Origin),
    destination: text(shipment.Destination),
    pickup_date: text(shipment.PickUpDate),
    delivered_date: text(shipment.DeliveryDate) || null,
    expected_delivery_date: text(shipment.ExpectedDeliveryDate) || null,
    tracking_events: events
  } }
}
