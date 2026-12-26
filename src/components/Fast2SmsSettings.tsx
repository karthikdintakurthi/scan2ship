'use client'

import { useEffect, useState, type FormEvent } from 'react'
import { authenticatedGet, authenticatedPost } from '@/lib/api-client'
import { messageId, trackingPage } from '@/lib/fast2sms/template'

const endpoint = '/api/admin/fast2sms'
type Status = {
  configured: boolean
  enabled: boolean
  recent: { orderId: number; state: string; reason: string | null; requestId: string | null }[]
}

export default function Fast2SmsSettings() {
  const [status, setStatus] = useState<Status>()
  const [busy, setBusy] = useState(true)
  const [confirmed, setConfirmed] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  async function load(body?: object, success = '') {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const response = body ? await authenticatedPost(endpoint, body) : await authenticatedGet(endpoint)
      const data = await response.json()
      if (!response.ok) {
        setError(data.error || 'Unable to update Fast2SMS settings.')
        return
      }
      setStatus(data)
      setConfirmed(false)
      setNotice(success)
    } catch {
      setError('Unable to confirm settings. Refresh before trying again.')
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const apiKey = new FormData(form).get('apiKey')
    form.reset()
    void load({ action: 'saveKey', apiKey }, 'API key saved. Sending preferences are unchanged.')
  }

  const action =
    'rounded-md bg-emerald-700 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-800 disabled:opacity-50'
  const secondary = 'text-sm font-medium text-gray-700 underline underline-offset-2 disabled:opacity-50'
  return (
    <section
      id="fast2sms"
      aria-labelledby="fast2sms-title"
      className="rounded-lg bg-white p-6 shadow-lg space-y-4"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 id="fast2sms-title" className="text-xl font-semibold text-gray-900">
          WhatsApp tracking alerts
        </h2>
        {status && (
          <span className={status.enabled ? 'text-emerald-700 font-medium' : 'text-gray-600'}>
            {status.enabled ? 'Enabled' : 'Off'}
          </span>
        )}
      </div>
      <p className="text-sm text-gray-600">
        Fast2SMS sends one WhatsApp message to the customer’s mobile when tracking is first assigned. This
        applies to all clients and works independently of WhatsApp order intake.
      </p>
      <div className="rounded-md bg-gray-50 p-4 text-sm text-gray-700 space-y-1">
        <p className="font-medium">Fast2SMS · tracking #{messageId}</p>
        <p>
          Your package from [reseller or company] has been shipped via [courier]. Tracking number: [AWB].
          Track your order: {trackingPage}. Thank you!
        </p>
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm text-emerald-800">
          {notice}
        </p>
      )}
      {status && (
        <>
          <form onSubmit={save} className="space-y-2">
            <label htmlFor="fast2sms-key" className="block text-sm font-medium text-gray-800">
              {status.configured ? 'Replace Fast2SMS API key' : 'Fast2SMS API key'}
            </label>
            <div className="flex flex-wrap gap-2">
              <input
                id="fast2sms-key"
                name="apiKey"
                type="password"
                required
                minLength={8}
                maxLength={512}
                autoComplete="new-password"
                spellCheck={false}
                disabled={busy}
                className="min-w-0 flex-auto rounded-md border border-gray-300 px-3 py-2 text-sm"
                placeholder={status.configured ? 'Key saved securely' : 'Paste API key'}
              />
              <button type="submit" disabled={busy} className={action}>
                Save key
              </button>
            </div>
          </form>
          {status.configured && (
            <div className="space-y-3">
              {!status.enabled && (
                <label className="flex items-start gap-2 text-sm text-gray-700">
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={confirmed}
                    className="mt-1"
                    onChange={(event) => setConfirmed(event.target.checked)}
                  />
                  I confirm all clients have permission to send customers WhatsApp shipment updates. Fast2SMS
                  charges may apply.
                </label>
              )}
              <div className="flex flex-wrap items-center gap-4">
                {status.enabled ? (
                  <button
                    className={action}
                    disabled={busy}
                    onClick={() =>
                      load({ action: 'disable' }, 'Alerts disabled. Pending alerts will be skipped.')
                    }
                  >
                    Disable alerts
                  </button>
                ) : (
                  <button
                    className={action}
                    disabled={busy || !confirmed}
                    onClick={() =>
                      load({ action: 'enable', confirmed }, 'Alerts enabled for new tracking assignments.')
                    }
                  >
                    Enable for all clients
                  </button>
                )}
                <button
                  className={secondary}
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm('Disable all tracking alerts and remove the saved Fast2SMS key?'))
                      void load({ action: 'removeKey' }, 'Key removed and alerts disabled.')
                  }}
                >
                  Remove key
                </button>
              </div>
            </div>
          )}
        </>
      )}
      <div className="border-t border-gray-200 pt-3 space-y-2 text-sm">
        <div className="flex items-center justify-between">
          <h3 className="font-medium text-gray-900">Recent alerts</h3>
          <button disabled={busy} onClick={() => load()} className={secondary}>
            {busy ? 'Loading…' : 'Refresh'}
          </button>
        </div>
        {status?.recent.length === 0 && <p className="text-gray-500">No tracking alerts yet.</p>}
        {status?.recent.map((row) => (
          <div key={row.orderId} className="flex flex-wrap justify-between gap-x-2">
            <span>Order #{row.orderId}</span>
            <span className="capitalize">{row.state}</span>
            <span className="text-gray-600 break-all">
              {row.requestId || row.reason?.replaceAll('_', ' ')}
            </span>
          </div>
        ))}
        {!!status?.recent.length && (
          <p className="text-xs text-gray-600">
            Accepted means Fast2SMS received the request. Check delivery in Fast2SMS.
          </p>
        )}
      </div>
    </section>
  )
}
