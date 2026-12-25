import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import TrackingPage from '../page'

it('submits only a mobile number and shows only the latest order summary', async () => {
  const user = userEvent.setup()
  const summary = { courier_service: 'Delhivery', tracking_status: 'Delivered', created_at: '2026-12-01' }
  const reply = (data: typeof summary) => ({ ok: true, json: async () => ({ success: true, data }) }) as Response
  jest.mocked(fetch).mockResolvedValueOnce(reply(summary))

  render(<TrackingPage />)
  const mobile = screen.getByLabelText('Mobile Number')
  const submit = screen.getByRole('button', { name: /Track Orders/ })
  expect(mobile).toBeRequired()
  expect(screen.getAllByRole('textbox')).toHaveLength(1)
  expect(screen.queryByText(/order reference|tracking number/i)).not.toBeInTheDocument()
  await user.type(mobile, '9000000000')
  await user.click(submit)
  expect(await screen.findByText('Latest order')).toBeInTheDocument()
  expect(screen.getByText('Delivered')).toBeInTheDocument()
  expect(screen.queryByText('Tracking number')).not.toBeInTheDocument()
  expect(screen.queryByRole('link')).not.toBeInTheDocument()
  expect(fetch).toHaveBeenCalledWith('/api/tracking', expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({ mobile: '9000000000' }),
  }))
})
