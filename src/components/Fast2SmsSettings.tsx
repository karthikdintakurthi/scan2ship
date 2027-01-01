'use client'

import { useEffect, useState, type FormEvent } from 'react'
import Link from 'next/link'
import { authenticatedGet, authenticatedPost } from '@/lib/api-client'
import { trackingPage } from '@/lib/tracking-mobile'
import { messageId } from '@/lib/fast2sms/template'

const endpoint = '/api/admin/fast2sms'
type Provider = 'meta' | 'fast2sms'
type Status = {
  provider: Provider
  metaTemplate: string | null
  otpProvider: Provider | 'off' | 'invalid'
  otpStats: { state: string; reason: string | null; count: number }[]
  configured: boolean
  enabled: boolean
}

export default function Fast2SmsSettings() {
  const [status, setStatus] = useState<Status>()
  const [provider, setProvider] = useState<Provider>('fast2sms')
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
        setError(data.error || 'Unable to update alert settings.')
        return
      }
      setStatus(data)
      setProvider(data.provider ?? 'fast2sms')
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
        Send one WhatsApp message to the customer when tracking is first assigned. This applies to all clients
        and works independently of WhatsApp order intake.
      </p>
      {status && (
        <>
          <label className="block text-sm font-medium text-gray-800">
            Shipment alert provider
            <select
              className="mt-1 block w-full rounded-md border border-gray-300 bg-white p-2 disabled:bg-gray-50"
              disabled={busy || status.enabled}
              value={provider}
              onChange={(event) => {
                setProvider(event.target.value === 'meta' ? 'meta' : 'fast2sms')
                setConfirmed(false)
              }}
            >
              <option value="fast2sms">Fast2SMS</option>
              <option value="meta">Meta WhatsApp Cloud API</option>
            </select>
          </label>
          {status.enabled && (
            <p className="text-sm text-gray-600">Disable alerts before switching providers.</p>
          )}
          <div className="rounded-md bg-gray-50 p-4 text-sm text-gray-700 space-y-1">
            {provider === 'meta' ? (
              status.metaTemplate ? (
                <>
                  <p className="font-medium">Meta · {status.metaTemplate}</p>
                  <p>Template fields in order — masked reseller or company name, courier, tracking number and {trackingPage}/[4-digit code]?awb=[AWB].</p>
                </>
              ) : (
                <p>Configure the Meta notification sender and utility template on the server first.</p>
              )
            ) : (
              <>
                <p className="font-medium">Fast2SMS · tracking #{messageId}</p>
                <p>
                  Your package from [masked reseller or company] has been shipped via [courier]. Tracking number:
                  [AWB]. Track your order: {trackingPage}/[4-digit code]?awb=[AWB]. Thank you!
                </p>
              </>
            )}
          </div>
        </>
      )}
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
          {provider === 'fast2sms' && (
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
          )}
          {(status.enabled || (provider === 'meta' ? status.metaTemplate : status.configured)) && (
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
                  I confirm all clients have permission to send customers WhatsApp shipment updates. Provider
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
                      load(
                        { action: 'enable', confirmed, ...(provider === 'meta' && { provider }) },
                        'Alerts enabled for new tracking assignments.',
                      )
                    }
                  >
                    Enable for all clients
                  </button>
                )}
                {provider === 'fast2sms' && status.configured && (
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
                )}
              </div>
            </div>
          )}
        </>
      )}
      {status?.otpProvider && (
        <div className="border-t border-gray-200 pt-3 text-sm text-gray-700 space-y-2">
          <h3 className="font-semibold">
            Tracking OTP ·{' '}
            {
              {
                off: 'Off',
                invalid: 'Check configuration',
                meta: 'Meta',
                fast2sms: 'Fast2SMS',
              }[status.otpProvider]
            }
          </h3>
          <p>OTP delivery is configured separately on the server.</p>
          {status.otpStats?.length > 0 && (
            <>
              <p className="font-medium">Meta OTP requests in the last 24 hours</p>
              <ul className="flex flex-wrap gap-2">
                {status.otpStats.map((row) => (
                  <li className="rounded-md bg-gray-100 px-2 py-1 capitalize" key={row.state + row.reason}>
                    {row.state} {row.count} {row.reason && ' · ' + row.reason.replaceAll('_', ' ')}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      <div className="border-t border-gray-200 pt-3">
        <Link
          href="/admin/settings/fast2sms-alerts"
          className="text-sm font-medium text-blue-700 hover:underline"
        >
          View alert history →
        </Link>
      </div>
    </section>
  )
}
