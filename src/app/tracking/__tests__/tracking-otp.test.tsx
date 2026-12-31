import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import TrackingPage from '../page'

const mobile = '9000000001'
const start = { challenge: 'first', retryAfter: 60, expiresIn: 300 }
const verified = { verified: true, expiresIn: 600 }
const orders = {
  data: {
    more: true,
    ordersByClient: [
      {
        clientName: 'Test Shop',
        orders: [
          {
            tracking_id: 'TEST123',
            courier_service: 'Delhivery',
            tracking_status: 'Delivered',
            search_type: 'customer',
            created_at: '2026-12-01',
          },
        ],
      },
    ],
  },
}
const previous = process.env.TRACKING_OTP_ENABLED
const previousDays = process.env.TRACKING_OTP_REMEMBER_DAYS
beforeEach(() => {
  process.env.TRACKING_OTP_ENABLED = 'true'
  delete process.env.TRACKING_OTP_REMEMBER_DAYS
  jest.mocked(fetch).mockReset()
})
afterEach(() => {
  jest.useRealTimers()
  if (previousDays === undefined) delete process.env.TRACKING_OTP_REMEMBER_DAYS
  else process.env.TRACKING_OTP_REMEMBER_DAYS = previousDays
  if (previous === undefined) delete process.env.TRACKING_OTP_ENABLED
  else process.env.TRACKING_OTP_ENABLED = previous
})
function response(data: object, status = 200) {
  jest.mocked(fetch).mockResolvedValueOnce({ ok: status === 200, status, json: async () => data } as Response)
}
async function submitNumber() {
  const user = userEvent.setup()
  render(<TrackingPage />)
  expect(screen.getByRole('status')).toHaveTextContent('WhatsApp verification for tracking')
  expect(screen.queryByText('OTP sent on WhatsApp')).toBeNull()
  expect(screen.queryByText('Test Shop')).toBeNull()
  await user.type(screen.getByLabelText('Mobile Number'), '+91 90000 00001')
  await user.click(screen.getByRole('button', { name: 'Track Orders' }))
  expect(fetch).toHaveBeenCalledWith(
    '/api/tracking/otp',
    expect.objectContaining({ body: JSON.stringify({ mobile, action: 'send' }) }),
  )
  return user
}

it('only requests orders after verification and asks again if the session expires during pagination', async () => {
  response(start)
  response({ error: 'Invalid or expired code.' }, 400)
  response(verified)
  response(orders)
  response({ code: 'OTP_REQUIRED' }, 401)
  const user = await submitNumber()
  const input = await screen.findByLabelText('WhatsApp verification code')
  expect(screen.getByRole('status')).toHaveTextContent('OTP sent on WhatsApp')
  expect(screen.getByRole('status')).toHaveTextContent('+91 9000000001')
  expect(screen.getByRole('status')).toHaveTextContent('within 5 minutes')
  expect(input).toHaveAttribute('autocomplete', 'one-time-code')
  expect(screen.getByText(/Resend in/)).toBeDisabled()
  await user.type(input, '123456')
  await user.click(screen.getByText('Verify and track orders'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Invalid or expired')
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(screen.queryByText('Test Shop')).toBeNull()
  await user.clear(input)
  await user.type(input, '012345')
  await user.click(screen.getByText('Verify and track orders'))
  expect(await screen.findByText('TEST123')).toBeInTheDocument()
  expect(fetch).toHaveBeenNthCalledWith(
    3,
    '/api/tracking/otp',
    expect.objectContaining({
      body: JSON.stringify({ mobile, action: 'verify', challenge: 'first', code: '012345', remember: true }),
    }),
  )
  expect(fetch).toHaveBeenNthCalledWith(
    4,
    '/api/tracking',
    expect.objectContaining({ body: JSON.stringify({ mobile, view: 'orders' }) }),
  )
  await user.click(screen.getByText(/Older shipments/))
  expect(await screen.findByText('Track Orders')).toBeInTheDocument()
  expect(screen.queryByText('TEST123')).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent(/Verify your mobile/)
})

it.each(['dtdc', 'delhivery'])('clears the shipment and asks for a new code if verification expires during live %s tracking', async courier => {
  response(start)
  response(verified)
  const merchant = orders.data.ordersByClient[0]
  const shipment = { ...merchant.orders[0], id: 42, courier_service: courier }
  response({ data: { ordersByClient: [{ ...merchant, orders: [shipment] }] } })
  response({ code: 'OTP_REQUIRED' }, 401)
  const user = await submitNumber()
  await user.type(await screen.findByLabelText('WhatsApp verification code'), '123456')
  await user.click(screen.getByText('Verify and track orders'))
  await user.click(await screen.findByRole('button', { name: 'Track Shipment' }))
  expect(await screen.findByText('Track Orders')).toBeInTheDocument()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText('TEST123')).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent('Verification expired')
})

it('shows a delivery failure without performing an unverified search', async () => {
  response({ error: 'Verification unavailable' }, 503)
  await submitNumber()
  expect(await screen.findByRole('alert')).toHaveTextContent('Verification unavailable')
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(screen.queryByText('OTP sent on WhatsApp')).toBeNull()
  expect(screen.queryByLabelText('WhatsApp verification code')).toBeNull()
})

it('keeps the short-session choice on resend and ends the session on number change', async () => {
  response({ ...start, retryAfter: 0 })
  response({ ...start, challenge: 'second' })
  response(verified)
  response(orders)
  response({ verified: false })
  const user = await submitNumber()
  await user.type(await screen.findByLabelText('WhatsApp verification code'), '121212')
  await user.click(screen.getByRole('checkbox'))
  await user.click(screen.getByText('Resend code'))
  expect(screen.getByRole('checkbox')).not.toBeChecked()
  const input = screen.getByLabelText('WhatsApp verification code')
  expect(input).toHaveValue('')
  await user.type(input, '987654')
  await user.click(screen.getByText('Verify and track orders'))
  expect(await screen.findByText('TEST123')).toBeInTheDocument()
  expect(fetch).toHaveBeenNthCalledWith(
    3,
    '/api/tracking/otp',
    expect.objectContaining({
      body: JSON.stringify({ mobile, action: 'verify', challenge: 'second', code: '987654' }),
    }),
  )
  await user.click(screen.getByText('Change number'))
  expect(await screen.findByLabelText('Mobile Number')).toHaveValue('')
  expect(screen.queryByText('Test Shop')).toBeNull()
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/tracking/otp',
    expect.objectContaining({ body: JSON.stringify({ action: 'forget', mobile }) }),
  )
})

it('remembers the browser for 30 days by default and lets the customer forget it', async () => {
  response(start)
  response({ verified: true, expiresIn: 30 * 86400 })
  response(orders)
  response({ verified: false })
  const user = await submitNumber()
  const remember = await screen.findByRole('checkbox', { name: 'Remember this browser for 30 days' })
  expect(remember).toBeChecked()
  await user.type(screen.getByLabelText('WhatsApp verification code'), '123456')
  await user.click(screen.getByText('Verify and track orders'))
  expect(await screen.findByText('TEST123')).toBeInTheDocument()
  expect(JSON.parse(jest.mocked(fetch).mock.calls[1][1]?.body as string)).toEqual({
    mobile, action: 'verify', challenge: 'first', code: '123456', remember: true,
  })
  await user.click(screen.getByRole('button', { name: 'Forget this device' }))
  expect(await screen.findByLabelText('Mobile Number')).toHaveValue('')
  expect(screen.queryByText('TEST123')).toBeNull()
  expect(fetch).toHaveBeenLastCalledWith('/api/tracking/otp', expect.objectContaining({
    body: JSON.stringify({ action: 'forget', mobile }),
  }))
})

it('opens orders directly on a valid cookie and clears the display after ten minutes without requesting an OTP', async () => {
  jest.useFakeTimers()
  const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime })
  response({ verified: true, expiresIn: 30 * 86400 - 1 })
  response(orders)
  render(<TrackingPage />)
  expect(fetch).not.toHaveBeenCalled()
  await user.type(screen.getByLabelText('Mobile Number'), mobile)
  await user.click(screen.getByRole('button', { name: 'Track Orders' }))
  expect(await screen.findByText('TEST123')).toBeInTheDocument()
  expect(screen.queryByLabelText('WhatsApp verification code')).toBeNull()
  expect(screen.getByText('Remembered on this browser')).toBeInTheDocument()
  act(() => jest.advanceTimersByTime(599000))
  expect(screen.getByText('TEST123')).toBeInTheDocument()
  act(() => jest.advanceTimersByTime(1000))
  expect(screen.queryByText('TEST123')).toBeNull()
  expect(screen.getByLabelText('Mobile Number')).toHaveValue('')
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('restores the configured default when changing numbers', async () => {
  process.env.TRACKING_OTP_REMEMBER_DAYS = '7'
  response(start)
  response({ ...start, challenge: 'second' })
  const user = await submitNumber()
  await user.click(await screen.findByRole('checkbox', { name: 'Remember this browser for 7 days' }))
  await user.click(screen.getByText('Change number'))
  await user.type(screen.getByLabelText('Mobile Number'), '9000000002')
  await user.click(screen.getByRole('button', { name: 'Track Orders' }))
  expect(await screen.findByRole('checkbox')).toBeChecked()
})

it.each(['0', '-1', '31', 'abc'])('keeps short sessions only for a disabled or invalid duration %s', async days => {
  process.env.TRACKING_OTP_REMEMBER_DAYS = days
  response(start)
  response(verified)
  response(orders)
  const user = await submitNumber()
  expect(await screen.findByLabelText('WhatsApp verification code')).toBeInTheDocument()
  expect(screen.queryByRole('checkbox')).toBeNull()
  await user.type(screen.getByLabelText('WhatsApp verification code'), '123456')
  await user.click(screen.getByText('Verify and track orders'))
  expect(JSON.parse(jest.mocked(fetch).mock.calls[1][1]?.body as string)).not.toHaveProperty('remember')
})
