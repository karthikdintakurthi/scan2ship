import '@testing-library/jest-dom'
import { fireEvent, render, screen } from '@testing-library/react'
import TrackingPage from './page'

const mobile = '9876543210'

function respond(data: object) {
  jest.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => data } as Response)
}

async function search() {
  jest.mocked(fetch).mockReset()
  const orders = ['dtdc', 'DTDC_COD', 'dtdc_plus', 'dtdc_api', ' DTDC Custom ', 'delhivery', 'dtdc']
    .map((courier_service, id) => ({
      id: id + 1, courier_service, tracking_id: id === 6 ? null : `AWB${id}`,
      tracking_status: null, created_at: '2026-12-01', search_type: 'reseller'
    }))
  respond({ success: true, data: {
    ordersByClient: [{ clientName: 'Shop', orders }]
  } })
  render(<TrackingPage />)
  fireEvent.change(screen.getByLabelText('Mobile Number'), { target: { value: '+91 ' + mobile } })
  fireEvent.click(screen.getByRole('button', { name: /Track Orders/ }))
  return screen.findAllByRole('button', { name: 'Track Shipment' })
}

it('offers tracking on demand for DTDC variants and Delhivery only when a waybill is available', async () => {
  expect(await search()).toHaveLength(6)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('link')).not.toBeInTheDocument()
  expect(screen.getByText('Tracking ID pending')).toBeInTheDocument()
})

it('loads and refreshes the selected shipment with the original search number without a login', async () => {
  await search()
  const data = { waybill: 'AWB2', current_status: 'In Transit', expected_delivery_date: '2026-12-04', tracking_events: [] }
  respond({ success: true, data })
  fireEvent.click(screen.getByRole('button', { name: 'AWB2' }))
  expect(await screen.findByText('In Transit')).toBeInTheDocument()
  expect(screen.getByText('Expected Delivery')).toBeInTheDocument()
  expect(screen.queryByText(/tracking history|no scan history/i)).toBeNull()
  expect(fetch).toHaveBeenLastCalledWith('/api/tracking/dtdc/public', expect.objectContaining({
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId: 3, mobile, awb: 'AWB2' })
  }))
  respond({ success: true, data: { ...data, current_status: 'Delivered', delivered_date: '2026-12-04' } })
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByText('Delivered')).toBeInTheDocument()
  expect(screen.getByText('Delivered Date')).toBeInTheDocument()
  expect(screen.queryByText(/tracking history|no scan history/i)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Close tracking' }))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('Mobile Number'), { target: { value: '9999999999' } })
  expect(screen.queryByText('AWB2')).not.toBeInTheDocument()
})

it('shows the Delhivery summary without history even if the response includes scans', async () => {
  await search()
  const data = {
    waybill: 'AWB5', current_status: 'Out for delivery', current_location: 'Hyderabad',
    tracking_events: [{ status: 'Dispatched', location: 'Chennai', timestamp: '2026-12-01T14:15:00' }]
  }
  respond({ success: true, data })
  fireEvent.click(screen.getByRole('button', { name: 'AWB5' }))
  expect(await screen.findByText('Out for delivery')).toBeInTheDocument()
  expect(screen.getByRole('dialog')).toHaveTextContent('Delhivery Package Tracking')
  expect(screen.getByText('Hyderabad')).toBeInTheDocument()
  expect(screen.queryByText(/Tracking History|Dispatched|Chennai/)).toBeNull()
  expect(fetch).toHaveBeenLastCalledWith('/api/tracking/delhivery/public', expect.objectContaining({
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId: 6, mobile, awb: 'AWB5' })
  }))
  respond({ success: true, data: { ...data, current_status: 'Delivered' } })
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByText('Delivered')).toBeInTheDocument()
  expect(screen.queryByText(/Tracking History|Dispatched|Chennai/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Close tracking' }))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(screen.getByText('AWB5')).toBeInTheDocument()
})

it('keeps Delhivery fallback in the modal and allows a retry without losing the search', async () => {
  const buttons = await search()
  respond({ success: false, fallback: true })
  fireEvent.click(buttons[5])
  const link = await screen.findByRole('link', { name: 'Track on Delhivery' })
  expect(link).toHaveAttribute('href', 'https://www.delhivery.com/track-v2/package/AWB5')
  expect(link).toHaveAttribute('target', '_blank')
  respond({ success: true, data: { waybill: 'AWB5', current_status: 'Picked up', tracking_events: [] } })
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(await screen.findByText('Picked up')).toBeInTheDocument()
  expect(screen.queryByRole('link')).not.toBeInTheDocument()
})
