import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import OrderReceipt from '@/app/view-orders/[id]/OrderReceipt'
import { authenticatedFetch } from '@/lib/api-client'

jest.unmock('isomorphic-dompurify')
jest.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ currentUser: { id: 'staff', clientId: 'pilot' } }),
}))
jest.mock('@/lib/api-client', () => ({ authenticatedFetch: jest.fn() }))

const get = jest.mocked(authenticatedFetch)
const order = {
  id: 42,
  name: 'Test Recipient',
  courier_service: 'manual',
  total_items: 1,
  weight: 100,
}
const ok = { ok: true, json: async () => order } as Response
const denied = { ok: false, status: 404 } as Response
const label = {
  ok: true,
  headers: new Headers({ 'content-type': 'text/html' }),
  text: async () =>
    '<html><head><style>p{color:black}</style></head><body><p>Waybill</p><script>alert(1)</script></body></html>',
} as Response

beforeEach(() => {
  get.mockReset()
  URL.createObjectURL = jest.fn(() => 'blob:label')
  URL.revokeObjectURL = jest.fn()
  jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

it('shows the matching manual order without automatically downloading', async () => {
  get.mockResolvedValueOnce(ok).mockResolvedValueOnce(label)
  render(<OrderReceipt id={42} download={false} />)
  expect(await screen.findByText('Test Recipient')).toBeInTheDocument()
  expect(screen.getByText('Pending')).toBeInTheDocument()
  expect(get).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'Download waybill' }))
  await waitFor(() => expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1))
  expect(get).toHaveBeenLastCalledWith(
    '/api/orders/42/waybill',
    expect.objectContaining({ cache: 'no-store' }),
  )
  const blob = jest.mocked(URL.createObjectURL).mock.calls[0][0] as Blob
  const reader = new FileReader()
  const contents = new Promise((resolve) => {
    reader.onload = () => resolve(reader.result)
  })
  reader.readAsText(blob)
  const html = await contents
  expect(html).toContain('Waybill')
  expect(html).toContain('Content-Security-Policy')
  expect(html).not.toContain('<script')
})

it('requires an authorized order before accessing a direct waybill link', async () => {
  get.mockResolvedValueOnce(denied)
  render(<OrderReceipt id={42} download />)
  await screen.findByText(/Unable to open/)
  expect(get).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('button')).toBeNull()
  expect(URL.createObjectURL).not.toHaveBeenCalled()
})

it('attempts a direct download once and offers a retry when the browser cannot download it', async () => {
  get.mockResolvedValueOnce(ok).mockResolvedValueOnce(denied).mockResolvedValueOnce(label)
  render(<OrderReceipt id={42} download />)
  await screen.findByText(/Download failed/)
  expect(URL.createObjectURL).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Download waybill' }))
  await screen.findByText(/Download requested/)
  expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1)
})
