export const customerNameError = 'Enter the customer’s name before creating the order.'

// Keep single names, initials and non-Latin scripts. A placeholder from an
// address formatter must never satisfy the required customer name field.
export function customerName(value: unknown): string {
  if (typeof value !== 'string') return ''
  const name = value.trim()
  const key = name.normalize('NFKC').replace(/[\s\u200b-\u200d_-]+/gu, ' ').trim()
  const placeholder = /^(?:no ?name|unknown|none|null|undefined|n *\/ *a|(?:name )?not (?:found|provided|available))\.?$/i
  if (!/\p{L}/u.test(name) || placeholder.test(key)) return ''
  return name
}
