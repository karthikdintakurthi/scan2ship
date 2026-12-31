import '@testing-library/jest-dom'
import { act, fireEvent, render, screen } from '@testing-library/react'
import OrderForm from '../OrderForm'

jest.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ currentClient: { id: 'client' }, currentUser: { id: 'user' }, refreshCredits: jest.fn() })
}))
jest.mock('@/hooks/usePickupLocation', () => ({
  usePickupLocation: () => ({ isLoaded: true, selectedPickupLocation: 'shop', pickupLocations: [{ value: 'shop', label: 'Shop' }] })
}))
jest.mock('@/lib/order-form-config', () => ({
  getOrderFormConfig: async () => ({ courierServices: [{ value: 'delhivery', label: 'Delhivery' }] })
}))
jest.mock('@/lib/pickup-location-config', () => ({ getPickupLocationConfig: async () => ({}) }))
jest.mock('@/lib/courier-service-config', () => ({ validateCourierServiceRestrictions: async () => ({ isValid: true }) }))
jest.mock('@/lib/order-config', () => ({
  getOrderConfig: async () => ({
    defaultPackageValue: 500, defaultWeight: 100, defaultTotalItems: 1, codEnabledByDefault: false,
    defaultProductDescription: 'Books'
  }),
  validateOrderData: async () => ({ isValid: true })
}))

const storageKey = 'order-submission:client:user'
const post = jest.mocked(fetch)
const response = (status: number, data: unknown) => ({ status, ok: status === 200, json: async () => data }) as Response
const completed = response(409, { completedSubmission: { reference: 'REF1', trackingId: 'AWB1', nextKey: 'next' } })
const success = response(200, { success: true, order: { referenceNumber: 'REF2' } })
const change = (id: string, value: string) => fireEvent.change(document.getElementById(id)!, { target: { value } })
const submit = async () => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Create (Separate )?Order$/ })) })
}
const keys = () => post.mock.calls.map(([, init]) => (init?.headers as Record<string, string>)['Idempotency-Key'])

beforeEach(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {})
  jest.spyOn(window, 'scrollTo').mockImplementation(() => {})
  jest.spyOn(window, 'confirm').mockReturnValue(false)
  localStorage.setItem('authToken', 'test')
  sessionStorage.setItem(storageKey, 'original')
  post.mockReset()
  await act(async () => { render(<OrderForm />) })
  for (const [id, value] of Object.entries({
    customer_name: 'Customer', mobile_number: '9876543210', address: 'New street', city: 'Delhi',
    state: 'Delhi', pincode: '110001', weight: '350', product_details: 'SKU123'
  })) change(id, value)
})

afterEach(() => {
  sessionStorage.clear()
  localStorage.clear()
  jest.restoreAllMocks()
})

it.each(['', '   ', 'No Name', '  nO   nAmE  ', 'N/A'])('requires a real customer name instead of %p', async name => {
  change('customer_name', name)
  await submit()
  expect(screen.getByRole('alert')).toHaveTextContent(/customer’s name/)
  expect(screen.getByLabelText(/Customer Name/)).toHaveAttribute('aria-invalid', 'true')
  expect(post).not.toHaveBeenCalled()
  expect(sessionStorage.getItem(storageKey)).toBe('original')
  change('customer_name', '  అంజలి  ')
  expect(screen.queryByRole('alert')).toBeNull()
  post.mockResolvedValueOnce(success)
  await submit()
  expect(keys()).toEqual(['original'])
  expect(JSON.parse(String(post.mock.calls[0][1]?.body))).toMatchObject({ name: 'అంజలి', address: 'New street' })
})

it.each(['text', 'image'])('keeps extracted %s details but clears a previous recipient and requires correction', async source => {
  post.mockResolvedValueOnce(response(200, {})).mockResolvedValueOnce(response(200, {
    success: true,
    formattedAddress: { customer_name: source === 'text' ? 'No Name' : undefined, address: 'Second street' },
  }))
  if (source === 'text') {
    change('addressDetail', 'Second street')
    fireEvent.click(screen.getByRole('button', { name: /Process Address/ }))
  } else {
    fireEvent.change(document.getElementById('imageInput')!, {
      target: { files: [new File(['address'], 'address.png', { type: 'image/png' })] },
    })
  }
  expect(await screen.findByRole('alert')).toHaveTextContent(/customer’s name/)
  const input = screen.getByLabelText(/Customer Name/)
  expect(input).toHaveValue('')
  expect(input).toHaveFocus()
  expect(document.getElementById('address')).toHaveValue('Second street')
  await submit()
  expect(post.mock.calls.map(([url]) => url)).not.toContain('/api/orders')
  change('customer_name', 'Priya')
  post.mockResolvedValueOnce(success)
  await submit()
  const orders = post.mock.calls.filter(([url]) => url === '/api/orders')
  expect(orders).toHaveLength(1)
  expect(JSON.parse(String(orders[0][1]?.body))).toMatchObject({ name: 'Priya', address: 'Second street' })
})

it('keeps the draft on cancel and reuses the confirmed key after a lost response', async () => {
  post.mockResolvedValueOnce(completed).mockRejectedValueOnce(new Error('Disconnected')).mockResolvedValueOnce(success)
  await submit()
  expect(screen.getByRole('alert')).toHaveTextContent('REF1')
  expect(screen.getByRole('alert')).toHaveTextContent('AWB1')
  expect(screen.getByRole('link', { name: 'View Orders' })).toHaveAttribute('target', '_blank')
  await submit()
  expect(window.confirm).toHaveBeenCalledTimes(1)
  expect(keys()).toEqual(['original'])
  expect(sessionStorage.getItem(storageKey)).toBe('original')
  expect(screen.getByDisplayValue('New street')).toBeInTheDocument()
  jest.mocked(window.confirm).mockReturnValue(true)
  await submit()
  expect(sessionStorage.getItem(storageKey)).toBe('next')
  expect(screen.getByText('Disconnected')).toBeInTheDocument()
  await submit()
  expect(keys()).toEqual(['original', 'next', 'next'])
  expect(new Set(post.mock.calls.map(([, init]) => init?.body)).size).toBe(1)
  expect(JSON.parse(String(post.mock.calls[2][1]?.body))).toMatchObject({ weight: '350', product_details: 'SKU123' })
  expect(sessionStorage.getItem(storageKey)).toBeNull()
})

it('rechecks further edits with the original key, including a return to the original details', async () => {
  post.mockResolvedValueOnce(completed).mockResolvedValueOnce(success)
  await submit()
  change('address', 'Original street')
  await submit()
  expect(keys()).toEqual(['original', 'original'])
  expect(window.confirm).not.toHaveBeenCalled()
})

it('never offers a separate order for an uncertain booking', async () => {
  post.mockResolvedValue(response(409, { error: 'Booking unconfirmed' }))
  await submit()
  change('weight', '400')
  await submit()
  expect(screen.getByText('Booking unconfirmed')).toBeInTheDocument()
  expect(screen.queryByText('Create Separate Order')).not.toBeInTheDocument()
  expect(keys()).toEqual(['original', 'original'])
  expect(window.confirm).not.toHaveBeenCalled()
})

it('verifies an existing waybill with the original payload and preserves subsequent edits', async () => {
  post.mockResolvedValueOnce(response(409, {
    error: 'Booking unconfirmed. Check REF2.', recovery: { action: 'verify-delhivery', originalRequired: false }
  })).mockResolvedValueOnce(response(409, { error: 'No match' })).mockResolvedValueOnce(success)
  await submit()
  const verify = screen.getByRole('button', { name: 'Verify and Save Order' })
  change('address', 'Later edit')
  const input = screen.getByLabelText('Existing Delhivery waybill')
  fireEvent.change(input, { target: { value: '123456789' } })
  await act(async () => { fireEvent.click(verify) })
  expect(screen.getByText('No match')).toBeInTheDocument()
  expect(screen.getByDisplayValue('Later edit')).toBeInTheDocument()
  fireEvent.change(input, { target: { value: '987654321' } })
  await act(async () => { fireEvent.click(verify) })
  expect(keys()).toEqual(['original', 'original', 'original'])
  expect(JSON.parse(String(post.mock.calls[2][1]?.body))).toEqual({
    ...JSON.parse(String(post.mock.calls[0][1]?.body)), finishOnly: true, recoveryWaybill: '987654321'
  })
  expect(screen.getByDisplayValue('Later edit')).toBeInTheDocument()
  expect(screen.getByText(/Saved original order REF2/)).toBeInTheDocument()
  expect(sessionStorage.getItem(storageKey)).toBe('original')
})

it('can finish saving an assigned waybill after a lost response and a draft change', async () => {
  post.mockRejectedValueOnce(new Error('Disconnected')).mockResolvedValueOnce(response(409, {
    error: 'Carrier assigned AWB1', recovery: { action: 'finish', originalRequired: true }
  })).mockResolvedValueOnce(success)
  await submit()
  change('weight', '400')
  await submit()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Finish Saving Order' })) })
  expect(keys()).toEqual(['original', 'original', 'original'])
  expect(JSON.parse(String(post.mock.calls[2][1]?.body))).toMatchObject({ finishOnly: true, weight: '350' })
  expect(screen.getByDisplayValue('400')).toBeInTheDocument()
})
