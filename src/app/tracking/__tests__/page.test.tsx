import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import TrackingPage from '../page'

it('tracks the latest order with mobile alone and shows full details with a reference', async () => {
  const user = userEvent.setup()
  const summary = { courier_service: 'Delhivery', tracking_status: 'Delivered', created_at: '2026-12-01' }
  const reply = (data: typeof summary) => ({ ok: true, json: async () => ({ success: true, data }) }) as Response
  const shipment = { ...summary, tracking_id: '123456', clientName: 'Merchant' }
  jest.mocked(fetch).mockResolvedValueOnce(reply(summary)).mockResolvedValueOnce(reply(shipment))

  render(<TrackingPage />)
  const mobile = screen.getByLabelText('Mobile Number')
  const reference = screen.getByLabelText('Order reference or tracking number (optional)')
  const submit = screen.getByRole('button', { name: /Track Orders/ })
  expect(mobile).toBeRequired()
  expect(reference).not.toBeRequired()
  await user.type(mobile, '9000000000')
  await user.click(submit)
  expect(await screen.findByText('Latest order')).toBeInTheDocument()
  expect(screen.getByText('Delivered')).toBeInTheDocument()
  expect(screen.queryByText('Tracking number')).not.toBeInTheDocument()
  expect(screen.queryByRole('link')).not.toBeInTheDocument()

  await user.type(reference, 'REF42')
  await user.click(submit)
  expect(await screen.findByText('Merchant')).toBeInTheDocument()
  expect(screen.getByText('123456')).toBeInTheDocument()
  expect(screen.getByRole('link')).toHaveAttribute('href', 'https://www.delhivery.com/track-v2/package/123456')
})
