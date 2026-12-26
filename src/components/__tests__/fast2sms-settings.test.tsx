import { fireEvent, render, screen } from '@testing-library/react'
import SystemSettingsPage from '@/app/admin/settings/page'
import { authenticatedGet, authenticatedPost } from '@/lib/api-client'

const mockUser = { role: 'master_admin' }
const mockRouter = { push: jest.fn() }
jest.mock('next/navigation', () => ({ useRouter: () => mockRouter }))
jest.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ currentUser: mockUser }) }))
jest.mock('@/lib/api-client', () => ({ authenticatedGet: jest.fn(), authenticatedPost: jest.fn() }))

const response = (data: unknown) => ({ ok: true, json: async () => data }) as Response
const route = '/api/admin/fast2sms'
const status = { configured: true, enabled: false, recent: [] }
beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(authenticatedGet).mockImplementation(async (url) => {
    if (url === route) return response({ ...status, configured: false })
    return response({ data: [], configs: [], configByCategory: {} })
  })
})

test('master saves a write-only key and separately enables tracking for all clients', async () => {
  mockUser.role = 'master_admin'
  jest
    .mocked(authenticatedPost)
    .mockResolvedValueOnce(response(status))
    .mockResolvedValueOnce(response({ ...status, enabled: true }))
    .mockResolvedValueOnce(response(status))
  render(<SystemSettingsPage />)
  const key = await screen.findByLabelText('Fast2SMS API key')
  expect(key).toHaveAttribute('type', 'password')
  fireEvent.change(key, { target: { value: 'test-secret-value' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save key' }))
  expect(await screen.findByLabelText('Replace Fast2SMS API key')).toHaveValue('')
  expect(authenticatedPost).toHaveBeenCalledWith(route, { action: 'saveKey', apiKey: 'test-secret-value' })
  const enable = screen.getByRole('button', { name: 'Enable for all clients' })
  expect(enable).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox', { name: /permission to send/ }))
  fireEvent.click(enable)
  expect(authenticatedPost).toHaveBeenLastCalledWith(route, { action: 'enable', confirmed: true })
  fireEvent.click(await screen.findByRole('button', { name: 'Disable alerts' }))
  expect(await screen.findByText(/Alerts disabled/)).toBeInTheDocument()
  expect(authenticatedPost).toHaveBeenLastCalledWith(route, { action: 'disable' })
})

test('other administrators never request or see Fast2SMS controls', async () => {
  mockUser.role = 'admin'
  render(<SystemSettingsPage />)
  await screen.findByText('System Configuration')
  expect(authenticatedGet).not.toHaveBeenCalledWith(route)
  expect(screen.queryByText('WhatsApp tracking alerts')).toBeNull()
})
