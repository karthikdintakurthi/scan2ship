/** @jest-environment node */
import type { NextRequest } from 'next/server'
import { POST as text } from '../format-address/route'
import { POST as image } from '../format-address-image/route'
import { callOpenAIWithRetry } from '@/lib/openai-utils'

jest.mock('next/server', () => ({
  NextResponse: class {
    static json(data: unknown, init?: { status?: number }) {
      return { status: init?.status ?? 200, json: async () => data }
    }
  },
}))
jest.mock('@/lib/prisma', () => ({ prisma: {} }))
jest.mock('@/lib/auth-middleware', () => ({
  authorizeUser: async () => ({ user: { id: 'operator', client: { id: 'shop' } } }),
  UserRole: { CHILD_USER: 'child_user' }, PermissionLevel: { WRITE: 'write' },
}))
jest.mock('@/lib/security-middleware', () => ({ applySecurityMiddleware: async () => null }))
jest.mock('@/lib/analytics-service', () => ({ AnalyticsService: { trackEvent: jest.fn() } }))
jest.mock('@/lib/credit-service', () => ({
  CreditService: {
    getCreditCost: () => 1, hasSufficientCredits: async () => true,
    deductTextProcessingCredits: jest.fn(), deductImageProcessingCredits: jest.fn(),
  },
}))
jest.mock('@/lib/openai-utils', () => ({ ...jest.requireActual('@/lib/openai-utils'), callOpenAIWithRetry: jest.fn() }))

const previous = process.env.OPENAI_API_KEY
beforeEach(() => {
  process.env.OPENAI_API_KEY = 'mock'
  jest.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  if (previous === undefined) delete process.env.OPENAI_API_KEY
  else process.env.OPENAI_API_KEY = previous
  jest.restoreAllMocks()
})

describe.each([['text', text], ['image', image]] as const)('%s address processing', (_, format) => {
  it.each([[undefined, ''], ['No Name', ''], ['Ravi', 'Ravi']])('handles customer name %p', async (name, expected) => {
    const fields = {
      mobile_number: '9000000000', address: '10 Test Road', city: 'Delhi',
      state: 'Delhi', country: 'India', pincode: '110001', reseller_name: 'Test Store',
    }
    const content = JSON.stringify({ ...fields, customer_name: name })
    jest.mocked(callOpenAIWithRetry).mockResolvedValueOnce({
      choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })
    const request = {
      json: async () => ({ addressText: fields.address }),
      formData: async () => ({ get: () => new File(['sample'], 'test.png', { type: 'image/png' }) }),
    } as unknown as NextRequest
    const response = await format(request)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ success: true, formattedAddress: { ...fields, customer_name: expected } })
  })
})
