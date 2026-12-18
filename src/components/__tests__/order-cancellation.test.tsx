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

it('shows the failed cancellation and removes only the confirmed order from View Orders', async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {})
  localStorage.setItem('authToken', 'test.auth.token')
  const common = { pickup_location: 'shop', mobile: '9000000000', city: 'Delhi', state: 'Delhi', pincode: '110001',
    address: 'Shop', package_value: 400, weight: 100, total_items: 1, created_at: '2026-12-16T00:00:00Z' }
  let orders = [
    { ...common, id: 42, name: 'First', courier_service: 'dtdc_api', tracking_id: 'D123' },
    { ...common, id: 43, name: 'Second', courier_service: 'delhivery', tracking_id: 'DEL123' }
  ]
  jest.mocked(fetch).mockImplementation(async (url, init) => {
    if (init?.method === 'DELETE') {
      orders = orders.slice(1)
      return new Response(JSON.stringify({
        success: false, deletedOrders: [{ id: 42 }], error: 'Order #43 — Delhivery cancellation failed. Already dispatched.'
      }), { status: 409 })
    }
    return Object.assign(new Response(JSON.stringify(String(url).startsWith('/api/orders?') ? {
      orders, pagination: { currentPage: 1, totalPages: 1, totalCount: orders.length }
    } : {})), { ok: true })
  })
  render(<OrderList />)
  await screen.findByText('D123')
  fireEvent.click(screen.getAllByRole('checkbox')[0])
  fireEvent.click(screen.getByRole('button', { name: 'Delete 2 Orders' }))
  expect(screen.getByText(/will request cancellation/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
  const error = await screen.findByRole('alert')
  expect(error).toHaveTextContent('Deleted 1 of 2 orders.')
  expect(error).toHaveTextContent('Order #43 — Delhivery cancellation failed. Already dispatched.')
  expect(screen.queryByText('D123')).not.toBeInTheDocument()
  expect(screen.getByText('DEL123')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Delete 1 Order' })).toBeInTheDocument()
})
