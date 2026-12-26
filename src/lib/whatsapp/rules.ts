import { labels } from './labels'

// Shared by the master-admin editor, the inbox and the worker. Only these
// existing order fields may be configured. Address and COD checks stay fixed.
export const configurable = [
  'reference_number',
  'product_details',
  'product_description',
  'package_value',
  'weight',
  'total_items',
  'payment',
  'reseller_name',
  'reseller_mobile',
] as const
export type Field = (typeof configurable)[number]
export type FieldRules = Partial<
  Record<Field, { mode: 'default' | 'optional' | 'mandatory'; label?: string }>
>

const aliases: Record<Field, string[]> = {
  reference_number: [
    'order reference number',
    'order ref',
    'reference number',
    'reference',
    'ref',
    'order id',
    'order number',
    'order no',
    'invoice no',
    'invoice number',
  ],
  product_details: ['product', 'products', 'product details', 'sku details'],
  product_description: ['description', 'product description'],
  package_value: ['value', 'package value', 'price'],
  weight: ['weight'],
  total_items: ['qty', 'quantity', 'items', 'total items', 'pieces'],
  payment: ['payment', 'payment mode', 'payment type'],
  reseller_name: ['reseller name', 'reseller'],
  reseller_mobile: ['reseller mobile', 'reseller phone'],
}
export const normalized = (label: string) => label.trim().toLowerCase().replace(/\s+/g, ' ')
export function fieldNames(rules: FieldRules) {
  const result = { ...labels }
  for (const key of configurable) result[key] = rules[key]?.label || labels[key]
  return result
}

export function fieldAliases(rules: FieldRules) {
  const names = new Map<string, Field>()
  for (const key of configurable) {
    for (const name of [...aliases[key], labels[key], rules[key]?.label]) {
      if (!name) continue
      const n = normalized(name)
      if (names.has(n) && names.get(n) !== key) throw Error('Use a different label for each field.')
      names.set(n, key)
    }
  }
  return names
}

export function parseRules(raw: unknown): FieldRules {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Invalid field requirements.')
  const rules: FieldRules = {}
  for (const [name, rule] of Object.entries(raw)) {
    const key = name as Field
    if (
      !configurable.includes(key) ||
      !rule ||
      typeof rule !== 'object' ||
      Array.isArray(rule) ||
      Object.keys(rule).some((k) => k !== 'mode' && k !== 'label') ||
      !['default', 'optional', 'mandatory'].includes(rule.mode)
    )
      throw Error('Invalid field or requirement.')
    if (rule.label !== undefined && typeof rule.label !== 'string') throw Error('Invalid field label.')
    const label = rule.label?.trim()
    if (
      label &&
      (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .()/#_-]{0,39}$/u.test(label) ||
        /^(?:name|recipient|recipient name|mobile|phone|pin|pincode|pin code|city|state|address|courier|pickup|cod|cod amount|prepaid|awb|tracking|help|status|new|cancel|confirm|resume|pending)$/i.test(
          normalized(label),
        ) ||
        Object.entries(labels).some(([k, v]) => k !== key && normalized(v) === normalized(label)))
    ) {
      throw Error('Choose a distinct label of up to 40 characters without colons or line breaks.')
    }
    if (rule.mode !== 'default' || label) rules[key] = { mode: rule.mode, ...(label ? { label } : {}) }
  }
  fieldAliases(rules)
  return rules
}

export function captures(rules: FieldRules, key: Field) {
  return (
    (key !== 'reference_number' && key !== 'product_details') || (rules[key]?.mode ?? 'default') !== 'default'
  )
}

// Keep explicit input separate from inherited defaults even when a policy
// changes between the address, a confirmation and the booking job.
export function applyRequirements(d: Record<string, string>, rules: FieldRules) {
  const provided = new Set((d._provided || '').split(','))
  for (const key of configurable) {
    if (!captures(rules, key) || (rules[key]?.mode === 'mandatory' && !provided.has(key))) delete d[key]
  }
}
