import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { RechargeHistory, RechargeQueue } from '../RechargeRequests'

const row = {
  id: 'req', amount: 1000, requesterId: 'customer', requesterEmail: 'requester@example.test',
  transactionRef: 'RECHARGE-42', utrNumber: '123456789012', createdAt: '2026-12-24T10:00:00Z',
  clients: { companyName: 'Merchant', email: 'merchant@example.test' }
}

function response(data: unknown) {
  return Object.assign(new Response(JSON.stringify(data)), { ok: true })
}

beforeEach(() => {
  jest.mocked(fetch).mockReset()
  localStorage.setItem('authToken', 'test')
})
afterEach(() => {
  localStorage.clear()
  jest.restoreAllMocks()
})

it('shows the UTR, asks for confirmation and removes the reviewed request', async () => {
  const confirm = jest.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
  const onReviewed = jest.fn()
  jest.mocked(fetch).mockResolvedValueOnce(response({ requests: [row] }))
    .mockResolvedValueOnce(response({ success: true })).mockResolvedValueOnce(response({ requests: [] }))
  render(<RechargeQueue reviewerId="super" onReviewed={onReviewed} />)
  const approve = await screen.findByRole('button', { name: 'Approve' })
  expect(screen.getByText(/123456789012/)).toBeInTheDocument()
  fireEvent.click(approve)
  expect(fetch).toHaveBeenCalledTimes(1)
  fireEvent.click(approve)
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Merchant'))
  expect(await screen.findByText('No requests awaiting review.')).toBeInTheDocument()
  expect(fetch).toHaveBeenCalledWith('/api/admin/credits/recharges', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ id: 'req', decision: 'approved' })
  }))
  expect(onReviewed).toHaveBeenCalledTimes(1)
})

it('requires a rejection reason and keeps the wallet balance unchanged', async () => {
  const onReviewed = jest.fn()
  jest.mocked(fetch).mockResolvedValueOnce(response({ requests: [row] }))
    .mockResolvedValueOnce(response({ success: true })).mockResolvedValueOnce(response({ requests: [] }))
  render(<RechargeQueue reviewerId="super" onReviewed={onReviewed} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Reject' }))
  const reject = screen.getByRole('button', { name: 'Confirm rejection' })
  expect(reject).toBeDisabled()
  fireEvent.change(screen.getByLabelText('Reason for rejection'), { target: { value: 'No deposit' } })
  fireEvent.click(reject)
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('rejected'))
  expect(onReviewed).not.toHaveBeenCalled()
})

it('shows the requester the pending status and the final reason on refresh', async () => {
  jest.mocked(fetch).mockResolvedValueOnce(response({ requests: [{ ...row, status: 'pending' }] }))
    .mockResolvedValueOnce(response({ requests: [{ ...row, status: 'rejected', reason: 'No deposit' }] }))
  const view = render(<RechargeHistory revision={0} />)
  expect(await screen.findByText('Pending approval')).toBeInTheDocument()
  view.rerender(<RechargeHistory revision={1} />)
  expect(await screen.findByText('No deposit')).toBeInTheDocument()
  expect(screen.queryByText('Pending approval')).not.toBeInTheDocument()
})
