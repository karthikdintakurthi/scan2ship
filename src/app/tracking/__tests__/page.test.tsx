import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import TrackingPage from '../page'
import { courierLink, trackingMobile } from '@/lib/tracking-mobile'

const order = {
  courier_service: 'Delhivery',
  tracking_status: 'Delivered',
  tracking_id: 'TEST100',
  created_at: '2026-12-01',
  search_type: 'customer',
}
const merchant = {
  clientName: 'T••••p',
  orders: [order, { ...order, tracking_id: null, tracking_status: null }],
}
function reply(groups: unknown[]) {
  jest.mocked(fetch).mockResolvedValueOnce({
    ok: true,
    json: async () => ({ success: true, data: { ordersByClient: groups } }),
  } as Response)
}
async function lookUp() {
  const user = userEvent.setup()
  render(<TrackingPage />)
  expect(screen.getAllByRole('textbox')).toHaveLength(1)
  expect(screen.queryByText(/order reference|tracking number/i)).toBeNull()
  await user.type(screen.getByLabelText('Mobile Number'), '+91 90000 00000')
  await user.click(screen.getByRole('button', { name: /Track Orders/ }))
  return user
}
it('shows all matching shipments for one merchant, with working links, and clears results when editing', async () => {
  reply([merchant])
  const user = await lookUp()
  expect(await screen.findByText('Delivered')).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'T••••p' })).toBeInTheDocument()
  expect(screen.getByText('Tracking ID pending')).toBeInTheDocument()
  expect(screen.getByRole('link')).toHaveAttribute(
    'href',
    'https://www.delhivery.com/track-v2/package/TEST100',
  )
  expect(fetch).toHaveBeenCalledWith(
    '/api/tracking',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ mobile: '9000000000', view: 'orders' }),
    }),
  )
  await user.clear(screen.getByLabelText('Mobile Number'))
  expect(screen.queryByText('TEST100')).toBeNull()
})
it('lets a reseller switch between matching merchants', async () => {
  reply([
    merchant,
    {
      clientName: 'T••••p',
      orders: [{ ...order, tracking_id: 'B2', courier_service: 'dtdc_api', search_type: 'reseller' }],
    },
  ])
  const user = await lookUp()
  expect(await screen.findByText('Choose a merchant')).toBeInTheDocument()
  expect(screen.queryByText('TEST100')).toBeNull()
  await user.click(screen.getByText('T••••p (2)'))
  expect(screen.getByRole('heading', { name: 'T••••p (2)' })).toBeInTheDocument()
  expect(screen.getByText(/Reseller/)).toBeInTheDocument()
  expect(screen.getByRole('link')).toHaveAttribute('href', 'https://www.dtdc.com/track-your-shipment/')
  await user.click(screen.getByText('Change merchant'))
  await user.click(screen.getByText('T••••p (1)'))
  expect(screen.getByText('TEST100')).toBeInTheDocument()
  expect(screen.queryByText('B2')).toBeNull()
})
it('shows an empty result and rejects malformed input', async () => {
  reply([])
  await lookUp()
  expect(await screen.findByRole('alert')).toHaveTextContent('No orders')
  expect(trackingMobile('0 90000 00000')).toBe('9000000000')
  expect(trackingMobile('90000000001')).toBe('')
  expect(courierLink('manual', '123')).toBeNull()
  expect(courierLink('india_post', '123')).toContain('indiapost.gov.in')
})

it('lets customers browse older shipments without entering their number again', async () => {
  jest
    .mocked(fetch)
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { ordersByClient: [merchant], more: true } }),
    } as Response)
  reply([{ ...merchant, clientName: 'O••••p' }])
  const user = await lookUp()
  await user.click(await screen.findByText(/Older shipments/))
  expect(await screen.findByText('O••••p')).toBeInTheDocument()
  expect(screen.getByText(/Newer shipments/)).toBeEnabled()
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/tracking',
    expect.objectContaining({ body: JSON.stringify({ mobile: '9000000000', view: 'orders', page: 2 }) }),
  )
})
