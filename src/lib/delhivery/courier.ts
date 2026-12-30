export function isDelhiveryCourier(code: unknown): boolean {
  return typeof code === 'string' && code.trim().toLowerCase() === 'delhivery'
}

// Match the waybill used by the order list. Older imports may only have tracking_id.
export function delhiveryWaybill(order: {
  delhivery_waybill_number: string | null
  tracking_id: string | null
}) {
  return order.delhivery_waybill_number?.trim() || order.tracking_id?.trim() || null
}

export function isSingleWaybill(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(value)
}
