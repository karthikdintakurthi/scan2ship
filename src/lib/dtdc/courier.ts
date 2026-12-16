// All DTDC variants support tracking. Only dtdc_api should trigger booking.
export function isDtdcCourier(code: unknown): boolean {
  return typeof code === 'string' && code.trim().toLowerCase().startsWith('dtdc')
}
