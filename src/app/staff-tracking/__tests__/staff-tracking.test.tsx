import { fireEvent, render, screen } from '@testing-library/react'
import AuthWrapper from '@/components/AuthWrapper'
import StaffTrackingPage from '../page'

let mockSignedIn = true
jest.mock('next/navigation', () => ({ usePathname: () => '/staff-tracking' }))
jest.mock('@/hooks/useClientSide', () => ({ useClientSide: () => ({ isClient: true, isHydrated: true }) }))
jest.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    isAuthenticated: mockSignedIn, isLoading: false, currentClient: null,
    currentUser: mockSignedIn ? { role: 'child_user', name: 'Staff' } : null,
  }),
}))
jest.mock('@/components/SaaSLogin', () => function MockLogin() { return <div>Staff login</div> })
jest.mock('@/components/CreditWallet', () => () => null)

const mobile = '9000000001'
const token = 'staff-session'
const respond = (data: object, status = 200) => jest.mocked(fetch).mockResolvedValueOnce({
  ok: status === 200, status, json: async () => data,
} as Response)
const results = (courier_service: string, more = false) => ({ data: {
  ordersByClient: [{ clientName: 'T••••p', orders: [{
    id: 42, courier_service, tracking_id: 'ABC123', created_at: '2026-12-01', search_type: 'reseller',
  }] }], more,
} })
const renderPage = () => render(<AuthWrapper><StaffTrackingPage /></AuthWrapper>)
const lookup = () => {
  fireEvent.change(screen.getByLabelText('Mobile Number'), { target: { value: '+91 ' + mobile } })
  fireEvent.click(screen.getByRole('button', { name: /Track Orders/ }))
}

beforeEach(() => {
  mockSignedIn = true
  jest.mocked(fetch).mockReset()
  localStorage.setItem('authToken', token)
})
afterEach(() => localStorage.removeItem('authToken'))

it('requires login before showing the search and links it from desktop and mobile navigation', () => {
  mockSignedIn = false
  const page = renderPage()
  expect(screen.getByText('Staff login')).toBeInTheDocument()
  expect(screen.queryByLabelText('Mobile Number')).toBeNull()
  mockSignedIn = true
  page.rerender(<AuthWrapper><StaffTrackingPage /></AuthWrapper>)
  expect(screen.getByRole('link', { name: 'Tracking' })).toHaveAttribute('href', '/staff-tracking')
  fireEvent.click(screen.getByRole('button', { name: 'Open main menu' }))
  expect(screen.getAllByRole('link', { name: 'Tracking' })).toHaveLength(2)
  expect(fetch).not.toHaveBeenCalled()
})

it.each(['dtdc', 'delhivery'])('uses staff login for mobile search and live %s scans without OTP', async carrier => {
  respond(results(carrier))
  respond({ success: true, data: { waybill: 'ABC123', current_status: 'In transit',
    tracking_events: [{ status: 'Dispatched', location: 'Hub', timestamp: '2026-12-01T14:15:00' }] } })
  renderPage()
  lookup()
  fireEvent.click(await screen.findByRole('button', { name: 'Track Shipment' }))
  expect(await screen.findByText('In transit')).toBeInTheDocument()
  expect(screen.getByText('Tracking History')).toBeInTheDocument()
  expect(screen.getByText('Dispatched')).toBeInTheDocument()
  expect(screen.getByText(/Reseller/)).toBeInTheDocument()
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(fetch).toHaveBeenNthCalledWith(1, '/api/staff-tracking', expect.objectContaining({
    headers, body: JSON.stringify({ mobile, view: 'orders' }),
  }))
  expect(fetch).toHaveBeenNthCalledWith(2, '/api/staff-tracking/' + carrier, expect.objectContaining({
    headers, body: JSON.stringify({ orderId: 42, mobile, awb: 'ABC123' }),
  }))
  respond({}, 401)
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Sign in again')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText('ABC123')).toBeNull()
})

it('keeps pagination on the staff endpoint and clears stale orders on access denial', async () => {
  respond(results('dtdc', true))
  respond({}, 403)
  renderPage()
  lookup()
  fireEvent.click(await screen.findByText('Older shipments', { exact: false }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Sign in again')
  expect(fetch).toHaveBeenLastCalledWith('/api/staff-tracking', expect.objectContaining({
    body: JSON.stringify({ mobile, view: 'orders', page: 2 }),
  }))
  expect(screen.queryByText('ABC123')).toBeNull()
})
