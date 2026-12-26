'use client'

import { useEffect, useRef, useState } from 'react'
import { Printer, TriangleAlert } from 'lucide-react'
import { authenticatedFetch } from '@/lib/api-client'
import { downloadDocument, fetchLabel, printableDocument, type PreparedLabel } from '@/lib/waybill-document'
import {
  printStatus,
  waybillFormats,
  type PrintRecord,
  type PrintSummary,
  type WaybillFormat,
} from '@/lib/waybill-print'

export type PrintAction = {
  kind: 'history' | 'single' | 'bulk' | 'download'
  ids: number[]
  format: WaybillFormat
}

function describe(record: PrintRecord) {
  const time = new Date(record.printedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })
  return record.userName + ' · ' + time + ' · ' + waybillFormats[record.format]
}

export function WaybillBadge({ order, onClick }: { order: PrintSummary; onClick: () => void }) {
  const last = order.waybillPrints?.[0]
  const count = order.waybillPrintCount
  const updated = !count && last
  const color =
    count > 1 ? 'text-amber-700' : count ? 'text-emerald-700' : updated ? 'text-red-700' : 'text-slate-500'
  const Icon = updated ? TriangleAlert : Printer
  const title = [
    printStatus(order),
    count ? count + (count === 1 ? ' print' : ' prints') : '',
    last && 'Last printed by ' + describe(last),
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <button
      type="button"
      title={title}
      aria-label={'Order #' + order.id + ' · ' + title + ' · View print history'}
      onClick={onClick}
      className={'inline-flex items-center gap-1 rounded py-1 text-xs font-medium hover:underline ' + color}
    >
      <Icon size={14} aria-hidden /> #{order.id}
      {count > 0 && <span className="font-semibold">{count === 1 ? '✓' : '×' + count}</span>}
      {updated && <span>Reprint</span>}
    </button>
  )
}

const endpoint = '/api/orders/waybill-prints'
const primary =
  'rounded-lg bg-blue-700 px-4 py-2 font-medium text-white hover:bg-blue-800 disabled:opacity-50'
const secondary =
  'rounded-lg border border-slate-300 px-4 py-2 font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50'

async function summaries(ids: number[], signal: AbortSignal, history = false): Promise<PrintSummary[]> {
  const res = await authenticatedFetch(
    endpoint + '?ids=' + ids.join(',') + (history ? '&history=true' : ''),
    { signal, cache: 'no-store' },
  )
  if (!res.ok) throw Error('Orders unavailable')
  const rows: PrintSummary[] = await res.json()
  const byId = new Map(rows.map((row) => [row.id, row]))
  return ids.map((id) => {
    const row = byId.get(id)
    if (!row) throw Error('Order unavailable')
    return row
  })
}

type Step = 'loading' | 'history' | 'duplicate' | 'bulk' | 'blocked' | 'confirm' | 'failed' | 'changed'

export function WaybillPrintDialog({
  action,
  onClose,
  onDownload,
}: {
  action: PrintAction
  onClose: (confirmed?: number[]) => void
  onDownload?: (success: boolean) => void
}) {
  const { kind, ids, format } = action
  const dialog = useRef<HTMLDialogElement>(null)
  const controller = useRef<AbortController | null>(null)
  const [step, setStep] = useState<Step>('loading')
  const [rows, setRows] = useState<PrintSummary[]>([])
  const [labels, setLabels] = useState<PreparedLabel[]>([])
  const [skipped, setSkipped] = useState<number[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [confirmed, setConfirmed] = useState<number[]>()
  const batch = useRef('')
  const remaining = rows.filter((row) => !row.waybillPrintCount)
  const order = rows[0]
  const last = order?.waybillPrints[0]

  function open(prepared: PreparedLabel[]) {
    const html = printableDocument(prepared, format)
    if (kind === 'download') {
      downloadDocument(ids[0], html)
      onDownload?.(true)
    } else {
      const tab = window.open('', '_blank')
      if (!tab) {
        setStep('blocked')
        return
      }
      tab.opener = null
      tab.document.write(html)
      tab.document.close()
      tab.focus()
    }
    setStep('confirm')
  }

  useEffect(() => {
    dialog.current?.showModal?.()
    const abort = new AbortController()
    controller.current = abort
    const { signal } = abort
    async function prepare() {
      if (kind === 'history' || kind === 'bulk') {
        const data = await summaries(ids, signal, kind === 'history')
        if (signal.aborted) return
        setRows(data)
        setStep(kind)
        return
      }
      const label = await fetchLabel(ids[0], format, signal)
      if (signal.aborted) return
      setLabels([label])
      if (label.count > 0) {
        const data = await summaries(ids, signal)
        if (signal.aborted) return
        if (data[0].waybillRevision !== label.revision) throw Error('Label changed')
        setRows(data)
        setStep('duplicate')
      } else {
        open([label])
      }
    }
    prepare().catch(() => {
      if (signal.aborted) return
      if (kind === 'download') onDownload?.(false)
      else setStep('failed')
    })
    return () => abort.abort()
    // Only a new print request should open a window or start a file download.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [action])

  async function prepareBulk(selected: PrintSummary[]) {
    setStep('loading')
    const signal = controller.current!.signal
    const ready: PreparedLabel[] = []
    const failed: number[] = []
    for (const row of selected) {
      if (signal.aborted) return
      try {
        const label = await fetchLabel(row.id, format, signal)
        // Do not silently include a label someone else printed after the summary.
        if (label.revision !== row.waybillRevision || label.count !== row.waybillPrintCount)
          failed.push(row.id)
        else ready.push(label)
      } catch {
        failed.push(row.id)
      }
    }
    if (signal.aborted) return
    setSkipped(failed)
    if (!ready.length) return setStep('failed')
    setLabels(ready)
    try {
      open(ready)
    } catch {
      setStep('failed')
    }
  }

  async function confirm() {
    if (saving) return
    setSaving(true)
    setError('')
    try {
      batch.current ||= crypto.randomUUID()
      const res = await authenticatedFetch(endpoint, {
        method: 'POST',
        body: JSON.stringify({
          batchId: batch.current,
          format,
          labels: labels.map(({ id, revision }) => ({ id, revision })),
        }),
      })
      if (!res.ok) throw Error('Save failed')
      const result: { confirmed: number[]; changed: number[] } = await res.json()
      if (result.changed.length) {
        setConfirmed(result.confirmed)
        setSkipped((previous) => [...previous, ...result.changed])
        setStep('changed')
      } else onClose(result.confirmed)
    } catch {
      setError('Could not save the confirmation. Retry here without printing again.')
    } finally {
      setSaving(false)
    }
  }

  const titles = {
    loading: 'Preparing waybills…',
    history: 'Print history · #' + ids[0],
    duplicate: 'Waybill already printed',
    bulk: ids.length + (ids.length === 1 ? ' order selected' : ' orders selected'),
    blocked: 'Allow popups to open waybills',
    failed: 'Could not prepare waybills',
    confirm:
      labels.length === 1
        ? 'Did waybill #' + labels[0].id + ' print successfully?'
        : 'Did all ' + labels.length + ' waybills print successfully?',
    changed: 'Some labels changed before confirmation',
  }
  const close = () => {
    controller.current?.abort()
    onClose(confirmed)
  }
  const canConfirm = labels.every((label) => Number.isInteger(label.revision) && label.revision >= 0)
  return (
    <dialog
      ref={dialog}
      aria-labelledby="print-title"
      onCancel={(event) => {
        event.preventDefault()
        if (!saving) close()
      }}
      className="fixed inset-0 m-auto max-h-[85vh] w-[min(92vw,28rem)] overflow-y-auto rounded-2xl bg-white p-6 text-sm text-slate-700 shadow-xl backdrop:bg-slate-900/40"
    >
      <h2 className="mb-3 text-lg font-semibold text-slate-950" id="print-title">
        {titles[step]}
      </h2>
      {step === 'history' && order && (
        <>
          <p>
            {printStatus(order)} · {order.waybillPrintCount} on this label · {order.waybillPrints.length}{' '}
            total
          </p>
          <ol className="mt-3 divide-y divide-slate-200">
            {order.waybillPrints.map((record, index) => (
              <li key={index} className="py-2">
                {describe(record)}
                {record.revision !== order.waybillRevision && (
                  <span className="block text-xs text-slate-500">Previous label</span>
                )}
              </li>
            ))}
          </ol>
        </>
      )}
      {step === 'duplicate' && last && (
        <p>
          Order #{ids[0]} · {order.waybillPrintCount} confirmed
          <br />
          Last printed by {describe(last)}
        </p>
      )}
      {step === 'bulk' && (
        <p>
          {rows.length - remaining.length} already printed · {remaining.length} awaiting print
        </p>
      )}
      {step === 'failed' && <p>Refresh the orders and try again. No prints were recorded.</p>}
      {step === 'confirm' && (
        <p>
          {kind === 'download'
            ? 'Open the downloaded file and print it before confirming.'
            : 'Print from the new tab, then confirm here. If you cancelled or only previewed the labels, choose Cancel.'}
        </p>
      )}
      {step === 'changed' && (
        <p>{confirmed?.length} recorded. Print the latest versions of the skipped labels.</p>
      )}
      {skipped.length > 0 && (
        <p role="alert" className="mt-3 text-amber-800">
          Skipped changed or unavailable orders #{skipped.join(', #')}
        </p>
      )}
      {step === 'confirm' && !canConfirm && (
        <p role="alert">Print tracking is unavailable. Refresh before trying again.</p>
      )}
      {error && (
        <p className="mt-3 text-red-700" role="alert">
          {error}
        </p>
      )}
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <button type="button" className={secondary} disabled={saving} onClick={close}>
          {['history', 'failed', 'changed'].includes(step) ? 'Close' : 'Cancel'}
        </button>
        {step === 'bulk' && (
          <>
            {remaining.length > 0 && (
              <button type="button" className={primary} onClick={() => prepareBulk(remaining)}>
                Print remaining ({remaining.length})
              </button>
            )}
            {remaining.length < rows.length && (
              <button type="button" className={secondary} onClick={() => prepareBulk(rows)}>
                Print all ({rows.length})
              </button>
            )}
          </>
        )}
        {step === 'duplicate' && (
          <button type="button" className={primary} onClick={() => open(labels)}>
            Reprint anyway
          </button>
        )}
        {step === 'blocked' && (
          <button type="button" className={primary} onClick={() => open(labels)}>
            Open waybills
          </button>
        )}
        {step === 'confirm' && canConfirm && (
          <button type="button" className={primary} disabled={saving} onClick={confirm}>
            {saving ? 'Saving…' : 'Mark as printed'}
          </button>
        )}
      </div>
    </dialog>
  )
}
