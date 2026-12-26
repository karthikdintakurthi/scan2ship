import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { WaybillBadge, WaybillPrintDialog } from '../WaybillPrint'
import { authenticatedFetch } from '@/lib/api-client'
import type { PrintSummary } from '@/lib/waybill-print'

jest.unmock('isomorphic-dompurify')
jest.mock('@/lib/api-client', () => ({ authenticatedFetch: jest.fn() }))
const api = jest.mocked(authenticatedFetch)
const summary = (id: number, count = 0, revision = 1): PrintSummary => ({
  id,
  waybillRevision: revision,
  waybillPrintCount: count,
  waybillPrints: count
    ? [{ format: 'a5', userName: 'Operator', printedAt: '2026-12-26T00:00:00Z', revision }]
    : [],
})
const json = (data: unknown) => ({ ok: true, json: async () => data }) as Response
const label = (count = 0, revision = 1) =>
  ({
    ok: true,
    headers: new Headers({
      'content-type': 'text/html',
      'x-waybill-revision': String(revision),
      'x-waybill-print-count': String(count),
    }),
    text: async () =>
      '<html><head><style>.label{color:black}</style></head><body><section>Label</section></body></html>',
  }) as Response
const failed = { ok: false } as Response
const write = jest.fn()
const close = jest.fn()
beforeEach(() => {
  api.mockReset()
  jest.clearAllMocks()
  jest
    .spyOn(window, 'open')
    .mockReturnValue({ document: { write, close: jest.fn() }, focus: jest.fn() } as unknown as Window)
})
afterEach(() => jest.restoreAllMocks())

it('exposes the current count, previous label warning and staff on accessible badges', () => {
  const order = summary(1, 2)
  const { rerender } = render(<WaybillBadge order={order} onClick={close} />)
  fireEvent.click(screen.getByRole('button', { name: /Reprinted.*2 prints.*Operator/ }))
  expect(close).toHaveBeenCalled()
  rerender(<WaybillBadge order={{ ...order, waybillPrintCount: 0, waybillRevision: 2 }} onClick={close} />)
  expect(screen.getByRole('button', { name: /reprint required/ })).toBeInTheDocument()
})

it('checks live status and waits for permission before opening a duplicate', async () => {
  api.mockResolvedValueOnce(label(1)).mockResolvedValueOnce(json([summary(1, 1)]))
  render(<WaybillPrintDialog action={{ kind: 'single', ids: [1], format: 'thermal' }} onClose={close} />)
  await screen.findByText(/Last printed by Operator/)
  expect(window.open).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Reprint anyway'))
  expect(window.open).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByText('Cancel'))
  expect(close).toHaveBeenCalledWith(undefined)
  expect(api).toHaveBeenCalledTimes(2)
})

it('keeps blocked previews unconfirmed and retries saving with the same batch ID', async () => {
  jest.mocked(window.open).mockReturnValueOnce(null)
  api
    .mockResolvedValueOnce(label())
    .mockResolvedValueOnce(failed)
    .mockResolvedValueOnce(json({ confirmed: [1], changed: [] }))
  render(<WaybillPrintDialog action={{ kind: 'single', ids: [1], format: 'a5' }} onClose={close} />)
  fireEvent.click(await screen.findByText('Open waybills'))
  expect(api).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByText('Mark as printed'))
  await screen.findByText(/Retry here/)
  fireEvent.click(screen.getByText('Mark as printed'))
  await waitFor(() => expect(close).toHaveBeenCalledWith([1]))
  expect(api.mock.calls[1][1]?.body).toEqual(api.mock.calls[2][1]?.body)
  expect(write).toHaveBeenCalledTimes(1)
})

it('prints remaining in selection order and excludes failures and newly printed labels', async () => {
  api
    .mockResolvedValueOnce(json([summary(1, 1), summary(2), summary(3), summary(4), summary(5)]))
    .mockResolvedValueOnce(label())
    .mockResolvedValueOnce(failed)
    .mockResolvedValueOnce(label(1))
    .mockResolvedValueOnce(label())
    .mockResolvedValueOnce(json({ confirmed: [5], changed: [2] }))
  render(<WaybillPrintDialog action={{ kind: 'bulk', ids: [5, 1, 3, 4, 2], format: 'r4' }} onClose={close} />)
  fireEvent.click(await screen.findByText('Print remaining (4)'))
  await screen.findByText(/Skipped.*#3, #4/)
  expect(api.mock.calls[1][0]).toBe('/api/orders/5/waybill?r4=true')
  expect(write.mock.calls[0][0].match(/class="bulk-label"/g)).toHaveLength(2)
  fireEvent.click(screen.getByText('Mark as printed'))
  await screen.findByText(/Some labels changed/)
  expect(JSON.parse(String(api.mock.calls[5][1]?.body))).toMatchObject({
    labels: [
      { id: 5, revision: 1 },
      { id: 2, revision: 1 },
    ],
    format: 'r4',
  })
  fireEvent.click(screen.getByText('Close'))
  expect(close).toHaveBeenCalledWith([5])
})
