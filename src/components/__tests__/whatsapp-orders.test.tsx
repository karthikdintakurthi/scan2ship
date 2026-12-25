import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import WhatsAppPage from '@/app/whatsapp/page'
import { isAddress, missing, patch, quick } from '@/lib/whatsapp/fields'

const options = { pickup: [{ id: 'p', label: 'Shop' }], courier: [{ id: 'manual', label: 'Manual' }] }
it('validates incomplete and untrusted extraction without accepting sender or tracking overrides', () => {
  const result = patch(
    {
      name: 'No Name',
      mobile: '+91 90000 00001',
      pincode: '123',
      address: '<script>bad</script>',
      pickup: 'other',
      courier: 'Manual',
      tracking_id: 'AWB',
      clientId: 'fake',
    },
    options,
  )
  expect(result).not.toHaveProperty('tracking_id')
  expect(result).not.toHaveProperty('clientId')
  expect(result.address).not.toContain('<')
  expect(result.mobile).toBe('9000000001')
  expect(missing(result, null, options)).toEqual(expect.arrayContaining(['name', 'pincode', 'pickup']))
})
it('distinguishes a new shipment from corrections and ambiguous numeric replies', () => {
  expect(isAddress('New Buyer\n123 Street\nSalem')).toBe(true)
  expect(isAddress('Please change mobile to 9000000001')).toBe(false)
  expect(quick('Please change mobile to 9000000001', [], options)).toEqual({ mobile: '9000000001' })
  expect(quick('636010', ['pincode', 'cod_amount'], options)).toEqual({})
  expect(quick('COD 1499', [], options)).toEqual({ payment: 'cod', cod_amount: '1499' })
})
afterEach(() => {
  localStorage.clear()
  jest.restoreAllMocks()
})
it('shows conversation history and submits the reviewed version to the queue', async () => {
  localStorage.setItem('authToken', 'local')
  jest.spyOn(window, 'confirm').mockReturnValue(true)
  const fixture = {
    ...options,
    orderingEnabled: true,
    failures: [],
    requests: [
      {
        id: 'WA123456789ABC',
        staffName: 'Store manager',
        version: 4,
        status: 'AWAITING_INFORMATION',
        missing: ['pincode'],
        fields: { name: 'Test Buyer' },
      },
    ],
    history: [{ id: 1, direction: 'out', state: 'sent', text: 'Please provide the PIN' }],
  }
  jest.mocked(fetch).mockImplementation(async () => ({ ok: true, json: async () => fixture }) as Response)
  render(<WhatsAppPage />)
  fireEvent.click(await screen.findByText('Test Buyer'))
  expect(await screen.findByText('Please provide the PIN')).toBeInTheDocument()
  expect(screen.getByText(/Store manager/)).toBeInTheDocument()
  expect(screen.queryByRole('link', { name: /settings/i })).toBeNull()
  expect(screen.queryByRole('button', { name: /settings|linking code|save sender|revoke/i })).toBeNull()
  fireEvent.change(screen.getByLabelText(/PIN code/), { target: { value: '636010' } })
  fireEvent.click(screen.getByText('Approve and create'))
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      '/api/whatsapp',
      expect.objectContaining({ method: 'POST', body: expect.stringContaining('"version":4') }),
    ),
  )
  expect(await screen.findByText(/Queued/)).toBeInTheDocument()
})
