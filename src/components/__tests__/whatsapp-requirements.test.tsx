import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import WhatsAppSettings from '@/components/WhatsAppSettings'

it('saves per-client requirements without enabling a disabled client or changing sender settings', async () => {
  const response = (body: unknown) => ({ ok: true, json: async () => body }) as Response
  const data = {
    settings: { enabled: false, automatic: false, allowCod: false },
    users: [],
    senders: [],
    pickup: [],
    courier: [],
  }
  const fetchMock = jest
    .mocked(fetch)
    .mockReset()
    .mockResolvedValueOnce(response(data))
    .mockResolvedValueOnce(response({ success: true }))
    .mockResolvedValue(
      response({
        ...data,
        settings: {
          ...data.settings,
          fieldRules: {
            reference_number: { mode: 'mandatory', label: 'Invoice No' },
            product_details: { mode: 'optional' },
          },
          preventDuplicateReferences: true,
        },
      }),
    )
  render(<WhatsAppSettings clientId="client-A" companyName="Shop A" />)
  const reference = await screen.findByLabelText('Order reference')
  const duplicate = screen.getByLabelText(/Block duplicate/)
  expect(duplicate).toBeDisabled()
  fireEvent.change(reference, { target: { value: 'mandatory' } })
  fireEvent.change(screen.getByLabelText('Custom label for Order reference'), {
    target: { value: 'Invoice No' },
  })
  fireEvent.change(screen.getByLabelText('Product details'), { target: { value: 'optional' } })
  fireEvent.click(duplicate)
  fireEvent.click(screen.getByRole('button', { name: 'Save WhatsApp settings' }))
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
  const [endpoint, request] = fetchMock.mock.calls[1]
  expect(endpoint).toBe('/api/admin/settings/clients/client-A/whatsapp')
  expect(JSON.parse(String(request?.body))).toMatchObject({
    action: 'settings',
    enabled: false,
    automatic: false,
    preventDuplicateReferences: true,
    fieldRules: {
      reference_number: { mode: 'mandatory', label: 'Invoice No' },
      product_details: { mode: 'optional' },
    },
  })
  expect(screen.getByLabelText('Order reference')).toHaveValue('mandatory')
  expect(screen.getByLabelText(/Block duplicate/)).toBeChecked()
  expect(screen.getByLabelText('Enable WhatsApp orders')).not.toBeChecked()
})
