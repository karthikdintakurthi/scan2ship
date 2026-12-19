import '@testing-library/jest-dom'
import { fireEvent, render, screen, within } from '@testing-library/react'
import OrderList from '../OrderList'
import { getOrderFormConfig } from '@/lib/order-form-config'

jest.mock('exceljs', () => ({}))
jest.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ currentUser: { role: 'user' }, currentClient: {} }) }))
jest.mock('@/lib/order-form-config', () => ({ getOrderFormConfig: jest.fn() }))

afterEach(() => {
  localStorage.clear()
  jest.restoreAllMocks()
})

it.each([true, false])('shows DTDC Express in View Orders and details with active service=%s', async active => {
  jest.spyOn(console, 'log').mockImplementation(() => {})
  localStorage.setItem('authToken', 'test.auth.token')
  const courierServices = [{ value: 'dtdc', label: 'Manual DTDC' }]
  if (active) courierServices.push({ value: 'dtdc_api', label: 'DTDC API' })
  ;(getOrderFormConfig as jest.Mock).mockResolvedValue({ pickupLocations: [], courierServices })
  const common = { pickup_location: 'shop', mobile: '9000000000', city: 'Delhi', state: 'Delhi', pincode: '110001',
    address: 'Shop', package_value: 400, weight: 100, total_items: 1, created_at: '2026-12-16T00:00:00Z' }
  const orders = [
    { ...common, id: 42, name: 'First', courier_service: 'dtdc_api', tracking_id: 'D123' },
    { ...common, id: 43, name: 'Second', courier_service: 'dtdc', tracking_id: 'D456' }
  ]
  jest.mocked(fetch).mockImplementation(async url => ({
    ok: true, headers: new Map(), json: async () => String(url).startsWith('/api/orders?') ? { orders } : {}
  }) as unknown as Response)

  render(<OrderList />)
  const table = within(await screen.findByRole('table'))
  expect(table.getByText('DTDC Express')).toBeInTheDocument()
  expect(await table.findByText('Manual DTDC')).toBeInTheDocument()
  if (active) expect(screen.getByRole('option', { name: 'DTDC Express' })).toHaveValue('dtdc_api')
  fireEvent.click(table.getAllByRole('button', { name: 'View Details' })[0])
  expect(screen.getByText('Courier:').parentElement).toHaveTextContent('Courier: DTDC Express')
  expect(screen.getByText('DTDC Express Tracking')).toBeInTheDocument()
  expect(screen.queryByText('dtdc_api')).not.toBeInTheDocument()
})
