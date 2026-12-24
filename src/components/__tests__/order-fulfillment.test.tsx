import '@testing-library/jest-dom'
import { fireEvent, render, screen } from '@testing-library/react'
import OrderList from '../OrderList'

jest.mock('exceljs', () => ({}))
jest.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ currentUser: { role: 'user' }, currentClient: {} }) }))
jest.mock('@/lib/order-form-config', () => ({
  getOrderFormConfig: async () => ({ pickupLocations: [], courierServices: [] })
}))

afterEach(() => {
  localStorage.clear()
  jest.restoreAllMocks()
})

it('shows the saved waybill and separate sync warning, clears the old error, and hides Fulfill Order', async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {})
  const alert = jest.spyOn(window, 'alert').mockImplementation(() => {})
  localStorage.setItem('authToken', 'test.auth.token')
  const order = {
    id: 42, name: 'Buyer', courier_service: 'delhivery', pickup_location: 'shop',
    mobile: '9000000000', city: 'Delhi', state: 'Delhi', pincode: '110001', address: 'Shop',
    package_value: 400, weight: 100, total_items: 1, created_at: '2026-12-16T00:00:00Z',
    delhivery_api_error: 'Previous error', delhivery_api_status: 'failed'
  }
  let booked = false
  jest.mocked(fetch).mockImplementation(async (url, init) => {
    let data = {}
    if (url === '/api/orders/42/fulfill' && init?.method === 'POST') {
      booked = true
      data = { success: true, trackingId: '123456', waybillNumber: '123456', delhiveryOrderId: 'REF42',
        lastDelhiveryAttempt: '2026-12-17T00:00:00Z', warnings: ['Shopify tracking sync could not be confirmed.'] }
    } else if (String(url).startsWith('/api/orders?')) {
      data = { orders: [booked ? { ...order, tracking_id: '123456', delhivery_waybill_number: '123456',
        delhivery_api_error: null, delhivery_api_status: 'shipped' } : order] }
    }
    return Object.assign(new Response(JSON.stringify(data)), { ok: true })
  })

  render(<OrderList />)
  fireEvent.click(await screen.findByRole('button', { name: 'View Details' }))
  fireEvent.click(screen.getByRole('button', { name: 'Fulfill Order' }))
  expect(await screen.findByText('REF42')).toBeInTheDocument()
  expect(screen.getByText('Waybill:').parentElement).toHaveTextContent('123456')
  expect(alert).toHaveBeenCalledTimes(1)
  expect(alert).toHaveBeenCalledWith('Order fulfilled successfully! Tracking ID: 123456\nShopify tracking sync could not be confirmed.')
  expect(screen.queryByText(/Previous error/)).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Fulfill Order' })).not.toBeInTheDocument()
})
