// Both carriers expect centimetres as strings. Keep explicit zeroes for validation.
export function shipmentDimensionCm(value?: number | string | null): string {
  return value?.toString() || '10'
}
