const characters = new Intl.Segmenter('en', { granularity: 'grapheme' })

// Use the same fixed-width mask in tracking results and shipment alerts.
export function maskedMerchant(name: string | null) {
  const parts = Array.from(characters.segment(name?.trim() || ''), part => part.segment)
  if (parts.length < 2) return 'Merchant'
  return parts[0] + '••••' + (parts.length >= 4 ? parts[parts.length - 1] : '')
}
