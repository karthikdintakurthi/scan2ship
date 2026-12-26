import { patch, missing } from '../fields'
import { splitOrderInput, directAnswer, verifiedExtraction, productText } from '../order-input'
import { configurable, fieldNames, parseRules, applyRequirements } from '../rules'

const options = { pickup: [{ id: 'p', label: 'Shop' }], courier: [{ id: 'c', label: 'Manual' }] }
const base = {
  name: 'Buyer',
  mobile: '9000000001',
  pincode: '500001',
  address: 'Main Road',
  city: 'Hyderabad',
  state: 'Telangana',
  pickup: 'p',
  courier: 'c',
  payment: 'prepaid',
  weight: '100',
  package_value: '500',
  total_items: '1',
  product_description: 'Jewellery',
}
const rules = parseRules({
  reference_number: { mode: 'mandatory', label: 'Instagram Order ID' },
  product_details: { mode: 'mandatory', label: 'Packing list' },
})

it('keeps current behaviour for existing clients and validates only their chosen fields', () => {
  expect(missing(base, null, options)).toEqual([])
  expect(missing(base, null, options, rules)).toEqual(['reference_number', 'product_details'])
  expect(
    missing(base, null, options, {
      reference_number: { mode: 'optional' },
      product_details: { mode: 'optional' },
    }),
  ).toEqual([])
  expect(fieldNames(rules).reference_number).toBe('Instagram Order ID')
  expect(fieldNames({}).reference_number).toBe('Order reference')
  expect(missing({ ...base, mobile: '', payment: 'cod' }, null, options, rules)).toEqual(
    expect.arrayContaining(['mobile', 'cod_amount']),
  )
})

it('never counts configured defaults as explicit answers, including for existing drafts', () => {
  const all = parseRules(Object.fromEntries(configurable.map((k) => [k, { mode: 'mandatory' }])))
  const draft = {
    ...base,
    reference_number: 'R1',
    product_details: 'Bangles',
    reseller_name: 'Sender',
    reseller_mobile: '9876543210',
  }
  expect(missing(draft, null, options, all)).toEqual(expect.arrayContaining([...configurable]))
  expect(missing({ ...draft, _provided: configurable.join(',') }, null, options, all)).toEqual([])
  applyRequirements(draft, all)
  expect(draft).not.toHaveProperty('payment')
  expect(draft).not.toHaveProperty('weight')
  expect(draft.mobile).toBe(base.mobile)
})

it('handles explicit reference and product data without mistaking SKU, reference or invoice numbers for address fields', () => {
  const parts = splitOrderInput(
    'Instagram Order ID: 00123456\nPacking list: 9876543210, 1 kit\nBuyer\nMain Road\n500001',
    rules,
  )
  expect(parts.fields).toEqual({ reference_number: '00123456', product_details: '9876543210, 1 kit' })
  expect(parts.remaining).toBe('Buyer\nMain Road\n500001')
  expect(splitOrderInput('Ref: A1\nOrder ID: A2', rules).conflict).toBe(true)
  expect(directAnswer('000042', ['reference_number'], rules)).toEqual({ reference_number: '000042' })
  expect(directAnswer('2 gold bangles, 1 pearl necklace', ['product_details'], rules)).toEqual({
    product_details: '2 gold bangles, 1 pearl necklace',
  })
  expect(directAnswer('123456', ['reference_number', 'pincode'], rules)).toBeNull()
})

it('accepts the nine supported fields and preserves the difference between product details and description', () => {
  const all = parseRules(Object.fromEntries(configurable.map((k) => [k, { mode: 'mandatory' }])))
  const parts = splitOrderInput(
    'Order ID: SHOP/009\nProduct: Blue silk saree\nDescription: Textile\nValue: ₹2,500\nWeight: 0.5 kg\nQty: 2\nPayment: COD 350\nReseller: Rani\nReseller mobile: 9999999999',
    all,
  )
  expect(parts.remaining).toBe('')
  expect(patch(parts.fields, options)).toEqual({
    reference_number: 'SHOP/009',
    product_details: 'Blue silk saree',
    product_description: 'Textile',
    package_value: '2500',
    weight: '500',
    total_items: '2',
    payment: 'cod',
    cod_amount: '350',
    reseller_name: 'Rani',
    reseller_mobile: '9999999999',
  })
  expect(
    verifiedExtraction(
      { ...base, reference_number: 'invented', product_details: 'invented' },
      'Buyer, Main Road',
    ),
  ).toEqual(expect.not.objectContaining({ weight: '100' }))
  expect(
    verifiedExtraction(
      {
        reference_number: 'invented',
        product_details: 'invented',
        payment: 'prepaid',
        package_value: '500',
        total_items: '1',
        product_description: 'Buyer',
      },
      'Buyer, Main Road',
    ),
  ).toEqual({})
})

it('rejects unsupported rules, ambiguous labels and invalid printable fields', () => {
  for (const value of [
    [],
    null,
    { clientId: { mode: 'optional' } },
    { mobile: { mode: 'optional' } },
    { weight: { mode: 'off' } },
    { weight: { mode: 'optional', label: 'Order ID' } },
    { payment: { mode: 'mandatory', label: 'Address' } },
    { product_details: { mode: 'optional', label: 'x\nx' } },
  ])
    expect(() => parseRules(value)).toThrow()
  for (const ref of ['WA123456789ABC', '<script>', 'abc\nxyz', 'N/A', 'a'.repeat(81)])
    expect(patch({ reference_number: ref }, options).reference_number).toBe('')
  expect(productText('  SKU 1\r\nSKU 2 & 3 ')).toBe('SKU 1\nSKU 2 & 3')
  expect(productText('z'.repeat(2000))).toHaveLength(2000)
  expect(productText('z'.repeat(2001))).toBe('')
})
