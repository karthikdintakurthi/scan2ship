/** @jest-environment node */
import { callOpenAIWithRetry } from '@/lib/openai-utils'
import { extract, patch } from '../fields'

jest.mock('@/lib/openai-utils', () => ({ callOpenAIWithRetry: jest.fn() }))

const image = { url: 'data:image/jpeg;base64,dGVzdA==', rules: {} }
const address = { address: 'F No 202, Garden Heights, East Road', city: 'Salem', state: 'Tamil Nadu', pincode: '636010' }
const block = [
  'Priya Kumar', 'F NO 202, GARDEN HEIGHTS,', 'EAST ROAD,', 'SALEM,Tamil Nadu,636010', '9000000034',
].join('\n')

function respond(transcript: string, fields: object = {}, ambiguous = false) {
  const content = JSON.stringify({ fields: { ...address, ...fields }, transcript, ambiguous })
  jest.mocked(callOpenAIWithRetry).mockResolvedValueOnce({
    choices: [{ message: { content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })
}

it('recovers a standalone name and mobile below the PIN from a single image transcript', async () => {
  respond(block.replace(/\n/g, '\r\n\r\n'))
  const result = await extract('', [], image)
  expect(result.ambiguous).toBe(false)
  expect(result.data).toEqual({ ...address, name: 'Priya Kumar', mobile: '9000000034' })
})

it('handles initials, a placeholder name and a spaced Indian country code', async () => {
  respond(block.replace('Priya', 'P.').replace('9000000034', '+91 90000 00034'), { name: 'No Name' })
  expect((await extract('Prepaid', [], image)).data).toMatchObject({ name: 'P. Kumar', mobile: '9000000034' })
})

it('accepts Create Order keys with numeric evidence and keeps the normal destination checks', async () => {
  respond('To: Priya Kumar\nPhone: 9000000034\n123 Main Road\nSalem 636010', {
    customer_name: 'Priya Kumar', mobile_number: '+91 90000 00034', pickup: 'x', courier: 'y',
  })
  const { data } = await extract('', [], image)
  expect(patch(data, { pickup: [], courier: [] })).toEqual({ ...address, name: 'Priya Kumar', mobile: '9000000034' })
})

it.each([
  'From: Seller\n' + block,
  '9000000088\n' + block,
  'Invoice No: 123\n' + block,
  block.replace('9000000034', 'AWB: 9000000034'),
  block.replace('9000000034', '90000?0034'),
  block.replace('636010', '636011'),
])('does not infer recipient details from unsafe or incomplete blocks %#', async transcript => {
  respond(transcript)
  const { data } = await extract('', [], image)
  expect(data).not.toHaveProperty('mobile')
  expect(data).not.toHaveProperty('name')
})

it('keeps unverified or conflicting phone numbers out of the draft', async () => {
  respond(block, { mobile_number: '9000000088' })
  expect((await extract('', [], image)).data).not.toHaveProperty('mobile')
  respond(block)
  expect((await extract('Phone: 9000000088', [], image)).data).not.toHaveProperty('mobile')
})

it('does not infer a name from an address header or overwrite a supplied name', async () => {
  respond(block.replace('Priya Kumar', 'Shipping Address'))
  expect((await extract('', [], image)).data).not.toHaveProperty('name')
  respond(block, { name: 'P. Kumar' })
  expect((await extract('', [], image)).data.name).toBe('P. Kumar')
})

it('leaves ambiguous photos and plain-text messages alone', async () => {
  respond(block, {}, true)
  expect(await extract('', [], image)).toMatchObject({ ambiguous: true, data: address })
  respond(block)
  expect((await extract(block, [])).data).toEqual(address)
})
