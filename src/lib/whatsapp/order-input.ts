import { PRODUCT_DETAILS_MAX_LENGTH } from '@/lib/product-details'
import { captures, configurable, fieldAliases, normalized, type Field, type FieldRules } from './rules'
import type { Fields } from './fields'

export function validReference(value: string) {
  // References are printed in HTML and passed to couriers. Never silently
  // truncate, convert to numbers, or accept a Scan2Ship conversation ID.
  return (
    value.length <= 80 && /^#?[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) && !/\bWA[A-F0-9]{12}\b/i.test(value)
  )
}

export function validText(value: string) {
  return (
    !!value?.trim() &&
    /[\p{L}\p{N}]/u.test(value) &&
    !/^(?:none|unknown|null|undefined|n\/?a|skip|nil|not applicable|ok(?:ay)?|yes|no|thanks?)$/i.test(
      value.trim(),
    )
  )
}

export function productText(value: unknown) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\r\n?/g, '\n').trim()
  return text.length <= PRODUCT_DETAILS_MAX_LENGTH && validText(text) && !/[\x00-\x08\x0b-\x1f]/.test(text)
    ? text
    : ''
}

function valueFor(key: Field, value: string): Fields {
  const amount = value.replace(/^(?:₹|rs\.?|inr)\s*/i, '').replace(/,(?=\d{2,3}\b)/g, '')
  if (key === 'weight') {
    const match = value.match(/^(\d+(?:\.\d+)?)\s*(kg|kgs|g|grams?)?$/i)
    return { weight: match ? String(+match[1] * (/^kg/i.test(match[2] || '') ? 1000 : 1)) : '' }
  }
  if (key === 'total_items') return { total_items: value.replace(/\s*(?:pieces|pcs|items)$/i, '') }
  if (key === 'package_value') return { package_value: amount }
  if (key === 'payment') {
    const cod = value.match(/^(?:cod|cash on delivery)(?:\s*[:=]?\s*(?:₹|rs\.?|inr)?\s*([\d,.]+))?$/i)
    if (cod) return { payment: 'cod', ...(cod[1] ? { cod_amount: cod[1].replace(/,/g, '') } : {}) }
  }
  return { [key]: value }
}

// Separate labelled fields before address detection and AI extraction. A numeric
// order ID must never be interpreted as a PIN, phone, quantity or tracking ID.
export function splitOrderInput(text: string, rules: FieldRules) {
  if (!Object.keys(rules).length) return { fields: {} as Fields, remaining: text, conflict: false }
  const fields: Fields = {}
  const rest: string[] = []
  const aliases = fieldAliases(rules)
  let conflict = false
  for (const line of text.split(/\r?\n|[;|]\s*(?=[^:;|\n]{1,40}[:=])/)) {
    const pair =
      line.match(/^\s*([^:=]{1,40})[:=]\s*(.*?)\s*$/) ||
      line.match(/^\s*(order id|order ref|order reference|ref|reference|invoice no)\s+([#\w./-]+)\s*$/i)
    const key = pair && aliases.get(normalized(pair[1]))
    if (!pair || !key || !captures(rules, key) || !rules[key]) {
      rest.push(line)
      continue
    }
    for (const [k, v] of Object.entries(valueFor(key, pair[2]))) {
      if (k in fields && fields[k] !== v) conflict = true
      fields[k] = v
    }
  }
  return { fields, remaining: rest.join('\n').trim(), conflict }
}

export function directAnswer(text: string, waiting: string[], rules: FieldRules): Fields | null {
  if (!text || /^(prepaid|cod|cash on delivery)$/i.test(text)) return null
  if (
    waiting.includes('reference_number') &&
    captures(rules, 'reference_number') &&
    /^(?:ord(?:er)?|inv|ref)[-_/]?\d+$/i.test(text) &&
    validReference(text)
  )
    return { reference_number: text }
  if (waiting.length !== 1) return null
  const key = waiting[0] as Field
  if (!rules[key] || !captures(rules, key)) return null
  if (key === 'reference_number')
    return validReference(text) && validText(text) && !/^AWB[-#\d]/i.test(text)
      ? { reference_number: text }
      : null
  if (key === 'reseller_mobile' && /^[+\d .-]+$/.test(text)) return { reseller_mobile: text }
  if (key === 'weight' && /^\d+(?:\.\d+)?\s*(kgs?|grams?|g)?$/i.test(text)) return valueFor(key, text)
  if (key === 'total_items' && /^\d+\s*(pieces|pcs|items)$/i.test(text)) return valueFor(key, text)
  if (key === 'package_value' && /^(?:₹|rs\.?|inr|\d)/i.test(text)) return valueFor(key, text)
  if (
    ['product_details', 'product_description', 'reseller_name'].includes(key) &&
    !/^(?:change|update|correct|replace|set|please|mobile|phone|pin|address|name|awb|tracking|cod|prepaid|weight|value|qty|items?)\b/i.test(
      text,
    ) &&
    !/^[^:\n]{1,40}:/.test(text) &&
    !/^\d{6,}$/.test(text)
  )
    return { [key]: text }
  return null
}

export function isPackingList(text: string, waiting: string[]) {
  if (waiting.length !== 1 || waiting[0] !== 'product_details') return false
  const lines = text.split('\n').filter(Boolean)
  return lines.length >= 2 && lines.every((line) => /^\s*(?:[-•*]|\d{1,3}[.)x ]|sku[-: ])/i.test(line))
}

// Model output alone is never proof of a mandatory value. Match it to explicit
// sender text. Labelled fields and unambiguous direct replies bypass the model.
export function verifiedExtraction(data: Fields, text: string) {
  data = { ...data }
  delete data.reference_number
  delete data.product_details
  const source = normalized(text)
  for (const key of configurable) {
    const value = String(data[key] ?? '')
      .trim()
      .toLowerCase()
    if (!value) continue
    let supplied = source.includes(value)
    if (key === 'payment')
      supplied = value === 'cod' ? /\b(cod|cash on delivery)\b/.test(source) : /\bprepaid\b/.test(source)
    if (key === 'weight')
      supplied =
        [...source.matchAll(/\b(\d+(?:\.\d+)?)\s*(kgs?|grams?|g)\b/g)].some(
          (m) => +value === +m[1] * (m[2].startsWith('kg') ? 1000 : 1),
        ) || Number(source.match(/\bweight\s*[:=]?\s*(\d+(?:\.\d+)?)(?![\d.]|\s*kgs?\b)/)?.[1]) === +value
    if (key === 'total_items')
      supplied = [
        ...source.matchAll(
          /(?:qty|quantity|items?|pieces)\s*[:=]?\s*(\d+)\b|\b(\d+)\s*(?:items?|pieces|pcs)\b/g,
        ),
      ].some((m) => +value === +(m[1] || m[2]))
    if (key === 'package_value')
      supplied = [
        ...source
          .replace(/,/g, '')
          .matchAll(/(?:value|price|amount|₹|inr|rs\.?)\s*[:=]?\s*₹?\s*(\d+(?:\.\d+)?)/g),
      ].some((m) => +value === +m[1])
    if (key === 'reseller_mobile' || key === 'reseller_name')
      supplied = supplied && /\b(reseller|from|sender|agent)\b/.test(source)
    if (key === 'product_description')
      supplied = supplied && /\b(product|description|goods|commodity)\b/.test(source)
    if (!supplied) delete data[key]
  }
  return data
}
