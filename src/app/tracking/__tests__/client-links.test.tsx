import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import AuthWrapper from '@/components/AuthWrapper'
import ClientTrackingPage from '../[code]/page'

jest.mock('next/navigation', () => ({
  usePathname: () => '/tracking/4821',
  notFound: () => { throw Error('not found') },
}))
jest.mock('@/hooks/useClientSide', () => ({ useClientSide: () => ({ isClient: true, isHydrated: true }) }))
jest.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ isAuthenticated: false, isLoading: false }) }))
jest.mock('@/components/Navigation', () => () => null)
jest.mock('@/components/SaaSLogin', () => () => null)
jest.mock('@/lib/tracking-client', () => ({ resolveTrackingClient: async () => ({ clientId: 'private', code: '4821' }) }))

const previous = process.env.TRACKING_OTP_ENABLED
const page = (awb?: string | string[]) => ClientTrackingPage({
  params: Promise.resolve({ code: '4821' }), searchParams: Promise.resolve({ awb }),
})
const respond = (body: object) => jest.mocked(fetch).mockResolvedValueOnce({ ok: true, status: 200, json: async () => body } as Response)
beforeEach(() => {
  process.env.TRACKING_OTP_ENABLED = 'true'
  jest.mocked(fetch).mockReset()
})
afterEach(() => {
  if (previous === undefined) delete process.env.TRACKING_OTP_ENABLED
  else process.env.TRACKING_OTP_ENABLED = previous
})

it('opens only the linked shipment directly without login, mobile, cookie or OTP', async () => {
  respond({ awb: '00123', courier: 'Delhivery', status: 'In transit', expected: '2027-01-01T09:00:00Z', events: [{ status: 'Dispatched' }] })
  render(<AuthWrapper>{await page('00123')}</AuthWrapper>)
  expect(await screen.findByText('In transit')).toBeInTheDocument()
  expect(screen.getByText(/Expected delivery .*2027/)).toBeInTheDocument()
  expect(screen.queryByText(/Tracking history|Dispatched|No scans/i)).toBeNull()
  expect(screen.queryByText(/OTP|Mobile Number|merchant|private/i)).toBeNull()
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch).toHaveBeenCalledWith('/api/tracking/shipment', expect.objectContaining({
    credentials: 'omit', body: JSON.stringify({ trackingCode: '4821', awb: '00123' }),
  }))
})

it('rejects empty or repeated query parameters and never widens a missing match', async () => {
  await expect(page('')).rejects.toThrow('not found')
  await expect(page(['00123', '777'])).rejects.toThrow('not found')
  respond({ awb: '777', status: 'Delivered' })
  render(await page('00123'))
  expect(await screen.findByRole('alert')).toBeInTheDocument()
  expect(screen.queryByText(/Delivered|Mobile Number/)).toBeNull()
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('keeps an ordinary client link scoped through verification, pagination and forget', async () => {
  const user = userEvent.setup()
  const shipment = { tracking_id: '00123', courier_service: 'Delhivery', created_at: '2026-12-01', search_type: 'customer' }
  respond({ challenge: 'first', retryAfter: 60, expiresIn: 300 })
  respond({ verified: true, expiresIn: 600 })
  respond({ data: { orders: [shipment], more: true, clientName: 'Private' } })
  respond({ data: { orders: [{ ...shipment, tracking_id: '456' }] } })
  respond({ verified: false })
  render(<AuthWrapper>{await page()}</AuthWrapper>)
  await user.type(screen.getByLabelText('Mobile Number'), '9000000001')
  await user.click(screen.getByText('Track Orders'))
  await user.type(await screen.findByLabelText('WhatsApp verification code'), '123456')
  await user.click(screen.getByText('Verify and track orders'))
  expect(await screen.findByText('00123')).toBeInTheDocument()
  expect(screen.queryByText(/Private|merchant|••/i)).toBeNull()
  await user.click(screen.getByText(/Older shipments/))
  expect(await screen.findByText('456')).toBeInTheDocument()
  await user.click(screen.getByText('Change number'))
  expect(await screen.findByLabelText('Mobile Number')).toBeInTheDocument()
  expect(fetch).toHaveBeenCalledTimes(5)
  for (const [, init] of jest.mocked(fetch).mock.calls) expect(JSON.parse(String(init?.body)).trackingCode).toBe('4821')
})

it('keeps mobile lookup closed when verification is switched off', async () => {
  process.env.TRACKING_OTP_ENABLED = 'false'
  render(await page())
  expect(screen.getByText(/temporarily unavailable/)).toBeInTheDocument()
  expect(screen.queryByLabelText('Mobile Number')).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
})
