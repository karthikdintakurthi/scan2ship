export const PRODUCT_DETAILS_MAX_LENGTH = 2000

/** Omitted values stay omitted on PATCH-like updates; blank text clears the field. */
export function normalizeProductDetails(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') throw new Error('Product details must be text')
  const text = value.replace(/\r\n?/g, '\n').trim()
  if (text.length > PRODUCT_DETAILS_MAX_LENGTH) {
    throw new Error(`Product details must be ${PRODUCT_DETAILS_MAX_LENGTH} characters or fewer`)
  }
  return text || null
}

/** Plain user text must never become markup in downloadable waybill HTML. */
export function productDetailsHtml(value?: string | null, layout: 'compact' | 'wide' = 'compact'): string {
  if (!value?.trim()) return ''
  // Keep the larger text readable on 80 mm and 4R stock without adding extra padding.
  const fontSize = layout === 'wide' ? 18 : 16
  const escaped = value.replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[char]!))
  return `<section class="product-details" style="margin:2mm 0;padding:1.5mm 2mm;border:2px solid #000;color:#000;break-inside:auto;page-break-inside:auto;text-align:left;flex-shrink:0">
    <div style="font-weight:700;font-size:${fontSize - 2}px;text-transform:uppercase;line-height:1.25;margin-bottom:0.5mm;break-after:avoid">Product Details</div>
    <div style="white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;font-size:${fontSize}px;font-weight:700;line-height:1.25;orphans:2;widows:2">${escaped}</div>
  </section>`
}

/** Fixed-size labels must be allowed to continue onto another sheet for long notes. */
export function productDetailsLabelStyle(value?: string | null): string {
  return value?.trim()
    ? 'height:auto;max-height:none;display:block;break-inside:auto;page-break-inside:auto'
    : ''
}
