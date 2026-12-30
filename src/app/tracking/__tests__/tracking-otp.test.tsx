import { render, screen } from '@testing-library/react'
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
beforeEach(() => {
  process.env.TRACKING_OTP_ENABLED = 'true'
  jest.mocked(fetch).mockReset()
})
afterEach(() => {
  if (previous === undefined) delete process.env.TRACKING_OTP_ENABLED
  else process.env.TRACKING_OTP_ENABLED = previous
})
function response(data: object, status = 200) {
  jest.mocked(fetch).mockResolvedValueOnce({ ok: status === 200, status, json: async () => data } as Response)
}
async function requestCode() {
  const user = userEvent.setup()
  render(<TrackingPage />)
  expect(screen.getByRole('status')).toHaveTextContent('WhatsApp OTP required for tracking')
  expect(screen.queryByText('OTP sent on WhatsApp')).toBeNull()
  expect(screen.queryByText('Test Shop')).toBeNull()
  await user.type(screen.getByLabelText('Mobile Number'), '+91 90000 00001')
  await user.click(screen.getByRole('button', { name: 'Send OTP on WhatsApp' }))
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
  const user = await requestCode()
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
      body: JSON.stringify({ mobile, action: 'verify', challenge: 'first', code: '012345' }),
    }),
  )
  expect(fetch).toHaveBeenNthCalledWith(
    4,
    '/api/tracking',
    expect.objectContaining({ body: JSON.stringify({ mobile, view: 'orders' }) }),
  )
  await user.click(screen.getByText(/Older shipments/))
  expect(await screen.findByText('Send OTP on WhatsApp')).toBeInTheDocument()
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
  const user = await requestCode()
  await user.type(await screen.findByLabelText('WhatsApp verification code'), '123456')
  await user.click(screen.getByText('Verify and track orders'))
  await user.click(await screen.findByRole('button', { name: 'Track Shipment' }))
  expect(await screen.findByText('Send OTP on WhatsApp')).toBeInTheDocument()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText('TEST123')).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent('Verification expired')
})

it('shows a delivery failure without performing an unverified search', async () => {
  response({ error: 'Verification unavailable' }, 503)
  await requestCode()
  expect(await screen.findByRole('alert')).toHaveTextContent('Verification unavailable')
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(screen.queryByText('OTP sent on WhatsApp')).toBeNull()
  expect(screen.queryByLabelText('WhatsApp verification code')).toBeNull()
})

it('resets the code on resend, verifies the new challenge and ends the session on number change', async () => {
  response({ ...start, retryAfter: 0 })
  response({ ...start, challenge: 'second' })
  response(verified)
  response(orders)
  response({ verified: false })
  const user = await requestCode()
  await user.type(await screen.findByLabelText('WhatsApp verification code'), '121212')
  await user.click(screen.getByText('Resend code'))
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
