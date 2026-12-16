import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import DtdcSettings from './page'

jest.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ currentUser: { role: 'super_admin' } }) }))

function settings(hasTrackingToken: boolean) {
  return {
    companyName: 'Store',
    pickup_locations: [{ value: 'shop', label: 'Shop' }, { value: 'warehouse', label: 'Warehouse' }],
    dtdc_accounts: [
      { pickup: 'shop', production: false, enabled: false, hasTrackingToken: true },
      { pickup: 'shop', production: true, enabled: true, hasTrackingToken },
      { pickup: 'warehouse', production: false, enabled: true, hasTrackingToken: true }
    ]
  }
}

function respond(data: object) {
  jest.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => data } as Response)
}

async function openSettings() {
  jest.mocked(fetch).mockReset()
  respond({ clients: [{ id: 'client', companyName: 'Store' }] })
  respond(settings(false))
  render(<DtdcSettings />)
  await screen.findByRole('option', { name: 'Store' })
  fireEvent.change(screen.getByLabelText(/Client/), { target: { value: 'client' } })
  await screen.findByText(/Production tracking token missing/)
}

it('opens the active environment when loading a client and changing pickups', async () => {
  await openSettings()
  const environment = screen.getByLabelText(/Environment/)
  const pickup = screen.getByLabelText(/Pickup location/)
  expect(environment).toHaveValue('live')
  expect(screen.getByLabelText('Tracking token')).toBeRequired()
  fireEvent.change(environment, { target: { value: 'test' } })
  expect(screen.getByText(/editing a different environment/)).toBeInTheDocument()
  fireEvent.change(pickup, { target: { value: 'warehouse' } })
  expect(environment).toHaveValue('test')
  fireEvent.change(pickup, { target: { value: 'shop' } })
  expect(environment).toHaveValue('live')
})

it.each([true, false])('only confirms the token after checking the same production account (saved=%s)', async saved => {
  await openSettings()
  respond({ success: true })
  respond(settings(saved))
  const field = screen.getByLabelText('Tracking token')
  fireEvent.change(field, { target: { value: 'direct-token' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Production tracking token only' }))
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(4))
  const [, init] = jest.mocked(fetch).mock.calls[2]
  expect(init?.method).toBe('PATCH')
  expect(JSON.parse(String(init?.body))).toEqual({
    clientId: 'client', pickup: 'shop', production: true, trackingToken: 'direct-token'
  })
  if (saved) {
    expect(await screen.findByRole('status')).toHaveTextContent('Production tracking token saved')
    expect(field).toHaveValue('')
    expect(field).not.toBeRequired()
  } else {
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm a saved tracking token for Production')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  }
})
