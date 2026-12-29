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
      name: 'Test', created_at: '2026-12-01', search_type: 'reseller'
    }))
  respond({ success: true, data: {
    mobile, totalOrders: orders.length, ordersByClient: [{ clientId: 'shop', clientName: 'Shop', orders }]
  } })
  render(<TrackingPage />)
  fireEvent.change(screen.getByLabelText('Mobile Number'), { target: { value: mobile } })
  fireEvent.click(screen.getByRole('button', { name: /Track Orders/ }))
  return screen.findAllByRole('button', { name: 'Track Shipment' })
}

it('offers tracking on demand for every DTDC variant with an AWB and preserves Delhivery links', async () => {
  expect(await search()).toHaveLength(5)
  expect(fetch).toHaveBeenCalledTimes(1)
  const links = screen.getAllByRole('link', { name: /AWB5|Track on Delhivery/ })
  expect(links).toHaveLength(2)
  for (const link of links) {
    expect(link).toHaveAttribute('href', 'https://www.delhivery.com/track-v2/package/AWB5')
    expect(link).toHaveAttribute('target', '_blank')
  }
})

it('loads and refreshes the selected shipment with the original search number without a login', async () => {
  await search()
  fireEvent.change(screen.getByLabelText('Mobile Number'), { target: { value: '9999999999' } })
  const data = { waybill: 'AWB2', current_status: 'In Transit', tracking_events: [] }
  respond({ success: true, data })
  fireEvent.click(screen.getByRole('button', { name: 'AWB2' }))
  expect(await screen.findByText('In Transit')).toBeInTheDocument()
  expect(fetch).toHaveBeenLastCalledWith('/api/tracking/dtdc/public', expect.objectContaining({
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId: 3, mobile, awb: 'AWB2' })
  }))
  respond({ success: true, data: { ...data, current_status: 'Delivered' } })
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByText('Delivered')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Close tracking' }))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})
