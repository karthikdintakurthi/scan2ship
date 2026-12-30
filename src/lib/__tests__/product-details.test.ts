import { normalizeProductDetails, PRODUCT_DETAILS_MAX_LENGTH } from '@/lib/product-details'
import { createThermalLabelData, generateThermalLabelHTML, generateBulkThermalLabels } from '@/lib/thermal-label-generator'
import { createA5LabelData, generateA5LabelHTML, generateBulkA5Labels } from '@/lib/a5-label-generator'
import { createR4LabelData, generateR4LabelHTML, generateBulkR4Labels } from '@/lib/4r-label-generator'

describe('optional product details', () => {
  it('distinguishes omitted updates from an explicit clear and preserves multiline text', () => {
    expect(normalizeProductDetails(undefined)).toBeUndefined()
    expect(normalizeProductDetails(null)).toBeNull()
    expect(normalizeProductDetails(' \r\n ')).toBeNull()
    expect(normalizeProductDetails('  SKU-1 x2\r\nSKU-2 x1  ')).toBe('SKU-1 x2\nSKU-2 x1')
  })

  it('rejects non-text input and excessive length, while accepting the full limit', () => {
    for (const value of [42, true, {}, []]) expect(() => normalizeProductDetails(value)).toThrow('must be text')
    expect(normalizeProductDetails('x'.repeat(PRODUCT_DETAILS_MAX_LENGTH))).toHaveLength(PRODUCT_DETAILS_MAX_LENGTH)
    expect(() => normalizeProductDetails('x'.repeat(PRODUCT_DETAILS_MAX_LENGTH + 1))).toThrow('2000 characters')
  })
})

const order = {
  tracking_id: 'TEST-AWB', reference_number: 'TEST-REF', courier_service: 'manual',
  name: 'Test recipient', address: 'Test street', city: 'Test city', state: 'Test state',
  pincode: '500001', mobile: '9876543210', total_items: 1
}

describe.each([
  ['thermal', createThermalLabelData, generateThermalLabelHTML, generateBulkThermalLabels],
  ['A5', createA5LabelData, generateA5LabelHTML, generateBulkA5Labels],
  ['4R', createR4LabelData, generateR4LabelHTML, generateBulkR4Labels]
] as const)('%s product details printing', (format, createData, generate, generateBulk) => {
  it('emphasizes products in single and bulk labels without reserving space for blank details', () => {
    const data = createData({ ...order, product_details: 'Blue shirt x 2' }, {})
    for (const html of [generate(data), generateBulk([data, createData(order, {})])]) {
      const doc = new DOMParser().parseFromString(html, 'text/html')
      const sections = doc.querySelectorAll<HTMLElement>('.product-details')
      expect(sections).toHaveLength(1)
      const [heading, items] = sections[0].querySelectorAll('div')
      expect(heading.style.fontSize).toBe(format === 'A5' ? '16px' : '14px')
      expect(items.style.fontSize).toBe(format === 'A5' ? '18px' : '16px')
      expect(items.style.fontWeight).toBe('700')
      expect(items.style.overflowWrap).toBe('anywhere')
    }
  })

  it('renders all lines as plain text in both individual and bulk waybills', () => {
    const details = 'SKU-1 x2\n<script>alert("sku")</script> & SKU-2'
    const data = createData({ ...order, product_details: details }, {})
    for (const html of [generate(data), generateBulk([data, createData(order, {})])]) {
      const doc = new DOMParser().parseFromString(html, 'text/html')
      expect(doc.querySelectorAll('.product-details')).toHaveLength(1)
      expect(doc.querySelector('.product-details')?.textContent).toContain(details)
      expect(doc.querySelector('script')).toBeNull()
      expect(html).toContain('white-space:pre-wrap')
      expect(html).toContain('max-height:none')
    }
  })

  it('does not add an empty product-details section to existing orders', () => {
    for (const value of [undefined, null, '', ' \n ']) {
      const data = createData({ ...order, product_details: value }, {})
      expect(generate(data)).not.toContain('class="product-details"')
      expect(generateBulk([data])).not.toContain('class="product-details"')
    }
  })

  it('keeps the entire maximum-length value, including its last SKU', () => {
    const details = 'A'.repeat(1988) + '\nLAST-SKU-99'
    const data = createData({ ...order, product_details: details }, {})
    for (const html of [generate(data), generateBulk([data])]) {
      const doc = new DOMParser().parseFromString(html, 'text/html')
      expect(doc.querySelector('.product-details')?.textContent).toContain(details)
    }
  })
})
