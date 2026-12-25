import { render, screen } from '@testing-library/react'
import ClientSettingsPage from '@/app/admin/settings/clients/[id]/page'
import ClientConfigurationsPage from '@/app/admin/client-configurations/page'
import { authenticatedGet } from '@/lib/api-client'

const mockUser = { role: 'master_admin' }
jest.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ currentUser: mockUser }) }))
jest.mock('@/lib/api-client', () => ({ authenticatedGet: jest.fn() }))

const client = {
  id: 'pilot', name: 'Pilot', companyName: 'Pilot Shop', email: 'pilot@example.test',
  isActive: true, subscriptionStatus: 'active', _count: { users: 1, orders: 0 },
}
const response = (data: unknown) => ({ ok: true, json: async () => data }) as Response

it.each([
  ['master_admin', true, true],
  ['master_admin', false, false],
  ['admin', true, false],
] as const)('shows WhatsApp settings only to a master admin with a configured server (%s, %s)', async (role, whatsAppConfigured, visible) => {
  mockUser.role = role
  jest.mocked(authenticatedGet).mockResolvedValue(response({ clients: [client], whatsAppConfigured }))
  jest.mocked(fetch).mockReset().mockResolvedValueOnce(response({
    config: { client, whatsAppConfigured, pickupLocations: [], courierServices: [] },
  })).mockResolvedValue(response({ users: [], senders: [], pickup: [], courier: [] }))

  const list = render(<ClientConfigurationsPage />)
  await screen.findByText('Pilot Shop')
  expect(!!screen.queryByText('WhatsApp settings')).toBe(visible)
  list.unmount()

  render(<ClientSettingsPage params={Promise.resolve({ id: client.id })} />)
  await screen.findByText('Client Settings')
  expect(!!screen.queryByText('WhatsApp settings')).toBe(visible)
  expect(!!screen.queryByText('WhatsApp orders')).toBe(visible)
  if (visible) await screen.findByText('Generate linking code')
  expect(fetch).toHaveBeenCalledTimes(visible ? 2 : 1)
})
