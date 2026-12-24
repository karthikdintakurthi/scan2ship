'use client'

import { useEffect, useState } from 'react'

interface Recharge {
  id: string
  amount: number
  utrNumber: string
  createdAt: string
  status: 'pending' | 'approved' | 'rejected'
  reason?: string
}
interface PendingRecharge extends Omit<Recharge, 'status'> {
  requesterId: string
  requesterEmail: string
  transactionRef: string
  clients: { companyName: string; email: string }
}

function headers() {
  return { Authorization: 'Bearer ' + localStorage.getItem('authToken'), 'Content-Type': 'application/json' }
}

function useRequests<T>(url: string, revision: number) {
  const [rows, setRows] = useState<T[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    setError('')
    fetch(url, { headers: headers(), cache: 'no-store' }).then(async response => {
      if (!response.ok) throw new Error()
      const data = await response.json()
      if (active) setRows(data.requests)
    }).catch(() => {
      if (active) setError('Could not load recharge requests. Refresh to try again.')
    })
    return () => { active = false }
  }, [url, revision])
  return { rows, error }
}

function details(row: Recharge | PendingRecharge) {
  return <div>
    <div className="font-semibold text-gray-900">₹{row.amount.toLocaleString('en-IN')} · UTR {row.utrNumber}</div>
    <div className="text-sm text-gray-600">{new Date(row.createdAt).toLocaleString('en-IN')}</div>
  </div>
}

export function RechargeHistory({ revision }: { revision: number }) {
  const { rows, error } = useRequests<Recharge>('/api/credits/verify-payment', revision)
  if (error) return <p role="alert" className="mb-4 text-red-700">{error}</p>
  if (!rows?.length) return null
  return <section className="mb-8 rounded-lg bg-white shadow">
    <h2 className="border-b px-6 py-4 text-lg font-medium text-gray-900">Your recent recharge requests</h2>
    <ul className="divide-y">
      {rows.map(row => <li key={row.id} className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 break-all">
        {details(row)}
        <div className="text-sm">
          <span className={row.status === 'approved' ? 'text-green-700' : row.status === 'pending' ? 'text-amber-800' : 'text-red-700'}>
            {{ pending: 'Pending approval', approved: 'Approved', rejected: 'Rejected' }[row.status]}
          </span>
          {row.reason && <p className="text-gray-700">{row.reason}</p>}
        </div>
      </li>)}
    </ul>
  </section>
}

const queueUrl = '/api/admin/credits/recharges'
export function RechargeQueue({ reviewerId, onReviewed }: { reviewerId: string; onReviewed: () => void }) {
  const [revision, setRevision] = useState(0)
  const { rows, error } = useRequests<PendingRecharge>(queueUrl, revision)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [failure, setFailure] = useState('')
  const [rejectId, setRejectId] = useState('')
  const [reason, setReason] = useState('')

  async function decide(row: PendingRecharge, decision: 'approved' | 'rejected') {
    if (busy) return
    if (decision === 'approved' && !window.confirm(
      `Confirm receipt of ₹${row.amount.toLocaleString('en-IN')} for ${row.clients.companyName} (UTR ${row.utrNumber}) and grant ${row.amount} credits?`
    )) return
    setBusy(true)
    setFailure('')
    setMessage('')
    try {
      const response = await fetch(queueUrl, { method: 'POST', headers: headers(),
        body: JSON.stringify({ id: row.id, decision, reason: decision === 'rejected' ? reason.trim() : undefined }) })
      const result = await response.json()
      if (!response.ok) setFailure(result.error || 'Could not confirm the decision.')
      else {
        setMessage(`Recharge for ${row.clients.companyName} ${decision}.`)
        setRejectId('')
        if (decision === 'approved') onReviewed()
      }
    } catch {
      setFailure('No confirmation received. Check the queue and ledger before retrying.')
    } finally {
      setRevision(v => v + 1)
      setBusy(false)
    }
  }

  return <section className="mx-auto max-w-7xl px-4 pt-6 sm:px-6 lg:px-8">
    <div className="rounded-lg bg-white p-5 shadow">
      <h2 className="text-lg font-semibold text-gray-900">Pending recharges{rows && ` (${rows.length})`}</h2>
      <p className="text-sm text-gray-600">Check the amount and UTR against the receiving bank account before approving. Approvals add credits immediately.</p>
      {message && <p role="status" className="mt-2 text-green-800">{message}</p>}
      {(error || failure) && <p role="alert" className="mt-2 text-red-700">{error || failure}</p>}
      {!error && !rows?.length && <p className="mt-4 text-gray-600">{rows ? 'No requests awaiting review.' : 'Loading requests…'}</p>}
      <ul className="mt-3 divide-y">{rows?.map(row => <li key={row.id} className="flex flex-wrap items-center justify-between gap-4 py-4 text-sm text-gray-900">
        <div className="min-w-0 break-all">
          <strong>{row.clients.companyName}</strong> · {row.clients.email}
          <div>Requested by {row.requesterEmail}</div>
          <div className="text-gray-600">{row.transactionRef}</div>
        </div>
        <div className="break-all">{details(row)}</div>
        {row.requesterId === reviewerId ? <span>Another reviewer must decide.</span> :
          rejectId === row.id ? <form className="flex flex-wrap gap-2" onSubmit={e => { e.preventDefault(); decide(row, 'rejected') }}>
            <input required maxLength={500} aria-label="Reason for rejection" placeholder="Reason shown to requester" value={reason}
              onChange={e => setReason(e.target.value)} className="rounded border px-3 py-2" />
            <button disabled={busy || !reason.trim()} className="rounded bg-red-700 px-3 py-2 text-white disabled:opacity-50">Confirm rejection</button>
            <button type="button" onClick={() => setRejectId('')}>Cancel</button>
          </form> : <div className="flex gap-2">
            <button disabled={busy} onClick={() => { setReason(''); setRejectId(row.id) }} className="rounded border border-red-200 px-4 py-2 text-red-700">Reject</button>
            <button disabled={busy} onClick={() => decide(row, 'approved')} className="rounded bg-blue-600 px-4 py-2 text-white disabled:opacity-50">Approve</button>
          </div>}
      </li>)}</ul>
    </div>
  </section>
}
