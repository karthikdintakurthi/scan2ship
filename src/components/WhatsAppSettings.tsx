'use client'

import { FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import { MessageCircle, RefreshCw } from 'lucide-react'
import { configurable, type FieldRules } from '@/lib/whatsapp/rules'
import { labels } from '@/lib/whatsapp/labels'

type Option = { id: string; label: string }
type Defaults = { automatic: boolean; pickup: string | null; courier: string | null }
type Preferences = {
  settings:
    | (Defaults & {
        enabled: boolean
        allowCod: boolean
        fieldRules?: FieldRules
        preventDuplicateReferences?: boolean
      })
    | null
  pickup: Option[]
  courier: Option[]
  users: { id: string; name: string }[]
  number: string
  senders: (Defaults & {
    id: string
    phone: string
    userId: string
    verifiedAt: string | null
    active: boolean
  })[]
}

const field =
  'mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-normal text-slate-900'
const primary =
  'rounded-lg bg-emerald-700 px-4 py-2 font-semibold text-white hover:bg-emerald-800 disabled:opacity-50'
const secondary =
  'rounded-lg border border-slate-300 bg-white px-3 py-2 font-medium text-slate-800 hover:bg-slate-50'
const check = 'flex items-center gap-2 accent-emerald-700'

function OrderRequirements({ settings }: { settings: Preferences['settings'] }) {
  const rules = settings?.fieldRules
  const [referenceMode, setReferenceMode] = useState<string>(rules?.reference_number?.mode || 'default')
  return (
    <fieldset className="min-w-0 space-y-3 border-t border-slate-200 pt-4">
      <legend className="float-left w-full font-semibold text-base">Order field requirements</legend>
      <p className="clear-both pt-1 text-slate-600">
        Default keeps current behaviour. Optional accepts details when supplied. Mandatory asks the sender for
        a value before booking, even when a default exists. Recipient and courier requirements still apply.
      </p>
      <p className="text-slate-600">
        Choose Optional or Mandatory to print the sender’s order reference or product details on waybills.
        References include the recipient’s mobile suffix. Product details are separate from the courier
        description.
      </p>
      <div className="overflow-hidden rounded-lg border border-slate-200 divide-y divide-slate-200">
        <div className="hidden sm:grid grid-cols-3 gap-3 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-600">
          <span>Order field</span>
          <span>Requirement</span>
          <span>Custom WhatsApp label</span>
        </div>
        {configurable.map((key) => (
          <div key={key} className="grid items-center gap-2 p-3 sm:grid-cols-3 sm:gap-3">
            <label htmlFor={'wa-mode-' + key} className="font-medium">
              {labels[key]}
            </label>
            <select
              id={'wa-mode-' + key}
              name={'mode.' + key}
              className={field}
              defaultValue={rules?.[key]?.mode || 'default'}
              onChange={key === 'reference_number' ? (e) => setReferenceMode(e.target.value) : undefined}
            >
              <option value="default">Default</option>
              <option value="optional">Optional</option>
              <option value="mandatory">Mandatory</option>
            </select>
            <input
              className={field}
              name={'label.' + key}
              aria-label={'Custom label for ' + labels[key]}
              placeholder={key === 'reference_number' ? 'e.g. Invoice No' : labels[key]}
              maxLength={40}
              defaultValue={rules?.[key]?.label || ''}
            />
          </div>
        ))}
      </div>
      <label className={check + (referenceMode === 'default' ? ' text-slate-500' : '')}>
        <input
          type="checkbox"
          name="preventDuplicateReferences"
          disabled={referenceMode === 'default'}
          defaultChecked={settings?.preventDuplicateReferences}
        />
        Block duplicate order references for this client, even across different mobile numbers
      </label>
    </fieldset>
  )
}

function DefaultFields({
  data,
  prefs,
  sender = false,
}: {
  data: Preferences
  prefs?: Defaults | null
  sender?: boolean
}) {
  return (
    <div className="grid items-end gap-3 md:grid-cols-3">
      {(['pickup', 'courier'] as const).map((key) => {
        const value = prefs?.[key] || ''
        return (
          <label className="font-medium" key={key}>
            {key === 'pickup' ? 'Pickup location' : 'Courier'}
            <select name={key} defaultValue={value} className={field}>
              <option value="">{sender ? 'Use client default' : 'Use defaults or ask'}</option>
              {value && !data[key].some((o) => o.id === value) && (
                <option value={value}>Unavailable — choose another</option>
              )}
              {data[key].map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
        )
      })}
      <label className={check + ' py-2'}>
        <input type="checkbox" name="automatic" defaultChecked={prefs?.automatic} />
        Allow automatic booking
      </label>
    </div>
  )
}

async function query(endpoint: string, body?: object, signal?: AbortSignal) {
  const res = await fetch(endpoint, {
    cache: 'no-store',
    signal,
    headers: {
      Authorization: 'Bearer ' + localStorage.getItem('authToken'),
      'Content-Type': 'application/json',
    },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  })
  const result = await res.json()
  if (!res.ok) throw Error(result.error || 'Unable to load WhatsApp settings.')
  return result
}

export default function WhatsAppSettings({
  clientId,
  companyName,
}: {
  clientId: string
  companyName: string
}) {
  const endpoint = '/api/admin/settings/clients/' + encodeURIComponent(clientId) + '/whatsapp'
  const [data, setData] = useState<Preferences>()
  const [busy, setBusy] = useState(true)
  const [notice, setNotice] = useState<{ form: string; message: string; error?: boolean }>()
  const [code, setCode] = useState('')
  const section = useRef<HTMLElement>(null)
  const load = useCallback(
    async (signal?: AbortSignal) => {
      setBusy(true)
      try {
        const result = await query(endpoint, undefined, signal)
        if (!signal?.aborted) setData(result)
      } catch (e) {
        if (!signal?.aborted) setNotice({ form: 'load', error: true, message: (e as Error).message })
      } finally {
        if (!signal?.aborted) setBusy(false)
      }
    },
    [endpoint],
  )
  useEffect(() => {
    if (location.hash === '#whatsapp') section.current?.scrollIntoView()
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])
  useEffect(() => {
    if (!code) return
    const t = setTimeout(() => setCode(''), 15 * 60 * 1000)
    return () => clearTimeout(t)
  }, [code])
  async function save(action: 'settings' | 'add' | 'edit' | 'disable', id?: string, form?: HTMLFormElement) {
    if (busy) return
    const values: Record<string, unknown> = form ? Object.fromEntries(new FormData(form)) : {}
    if (action === 'settings') {
      const fieldRules = Object.fromEntries(
        configurable.map((key) => {
          const mode = values['mode.' + key]
          const label = values['label.' + key]
          delete values['mode.' + key]
          delete values['label.' + key]
          return [key, { mode, label }]
        }),
      )
      values.fieldRules = fieldRules
      values.preventDuplicateReferences = !!values.preventDuplicateReferences
    }
    setBusy(true)
    setNotice(undefined)
    try {
      const result = await query(endpoint, {
        action,
        id,
        ...values,
        enabled: !!values.enabled,
        automatic: !!values.automatic,
        allowCod: !!values.allowCod,
      })
      if (action === 'add') {
        setCode(result.code)
        form?.reset()
      } else {
        if (action === 'disable') setCode('')
        setNotice({
          form: action === 'disable' ? 'senders' : id || action,
          message: action === 'disable' ? 'Number revoked.' : 'Saved.',
        })
      }
      await load()
    } catch (e) {
      setNotice({ form: id || action, error: true, message: (e as Error).message })
      setBusy(false)
    }
  }
  function submit(e: FormEvent<HTMLFormElement>, action: 'settings' | 'add' | 'edit', id?: string) {
    e.preventDefault()
    void save(action, id, e.currentTarget)
  }
  const message = (form: string) =>
    notice?.form === form && (
      <p
        role={notice.error ? 'alert' : 'status'}
        className={notice.error ? 'text-red-700' : 'text-emerald-700'}
      >
        {notice.message}
      </p>
    )
  const senders = data?.senders.filter((s) => s.active) || []
  return (
    <section
      ref={section}
      id="whatsapp"
      aria-labelledby="whatsapp-heading"
      className="scroll-mt-20 mb-6 overflow-hidden rounded-xl border border-slate-200 bg-white text-sm text-slate-900 shadow-sm"
    >
      <header className="flex flex-wrap items-center gap-3 border-b border-slate-200 p-5">
        <MessageCircle className="text-emerald-700" size={25} />
        <div className="flex-1">
          <h2 id="whatsapp-heading" className="text-xl font-semibold">
            WhatsApp orders
          </h2>
          <p className="text-slate-600">{companyName}</p>
        </div>
        {data && (
          <span className={data.settings?.enabled ? 'font-medium text-emerald-700' : 'text-slate-600'}>
            {data.settings?.enabled ? 'Enabled' : 'Disabled'}
          </span>
        )}
        <button
          type="button"
          disabled={busy}
          className={secondary}
          onClick={() => {
            setNotice(undefined)
            void load()
          }}
          aria-label="Refresh WhatsApp settings"
        >
          <RefreshCw size={16} />
        </button>
      </header>
      {notice?.form === 'load' && <div className="px-5 py-3">{message('load')}</div>}
      {!data && busy && <p className="p-5">Loading WhatsApp settings…</p>}
      {data && (
        <fieldset disabled={busy} className="min-w-0 divide-y divide-slate-200">
          <form
            className="space-y-4 p-5"
            onSubmit={(e) => submit(e, 'settings')}
            key={JSON.stringify(data.settings)}
          >
            <h3 className="font-semibold text-base">Client defaults</h3>
            <div className="flex flex-wrap gap-5">
              <label className={check}>
                <input name="enabled" type="checkbox" defaultChecked={data.settings?.enabled} />
                Enable WhatsApp orders
              </label>
              <label className={check}>
                <input name="allowCod" type="checkbox" defaultChecked={data.settings?.allowCod} />
                Allow cash on delivery
              </label>
            </div>
            <DefaultFields data={data} prefs={data.settings} />
            <p className="text-slate-600">
              Staff must confirm each order unless automatic booking is enabled for both the client and the
              sender.
            </p>
            <OrderRequirements settings={data.settings} />
            <div className="flex items-center gap-3">
              <button className={primary}>Save WhatsApp settings</button>
              {message('settings')}
            </div>
          </form>
          <div className="space-y-4 p-5">
            <h3 className="font-semibold text-base">Allowed WhatsApp numbers</h3>
            {message('senders')}
            {!senders.length && <p className="text-slate-600">No staff numbers linked yet.</p>}
            {senders.map((s) => (
              <form
                key={JSON.stringify([s.id, s.pickup, s.courier, s.automatic])}
                className="rounded-lg border border-slate-200 p-4 space-y-3"
                onSubmit={(e) => submit(e, 'edit', s.id)}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <strong>{data.users.find((u) => u.id === s.userId)?.name || 'Inactive user'}</strong>
                  <span>+{s.phone}</span>
                  <span className={s.verifiedAt ? 'text-emerald-700' : 'text-amber-700'}>
                    {s.verifiedAt ? 'Linked' : 'Unverified'}
                  </span>
                </div>
                <DefaultFields data={data} prefs={s} sender />
                <div className="flex items-center flex-wrap gap-3">
                  <button className={secondary}>Save sender</button>
                  <button
                    type="button"
                    className="text-red-700 py-2"
                    onClick={() => {
                      if (window.confirm('Revoke this sender and block pending work?'))
                        void save('disable', s.id)
                    }}
                  >
                    Revoke
                  </button>
                  {message(s.id)}
                </div>
              </form>
            ))}
          </div>
          <form className="space-y-4 p-5" onSubmit={(e) => submit(e, 'add')}>
            <h3 className="font-semibold text-base">Link a staff member</h3>
            {!data.settings?.enabled && (
              <p className="text-slate-600">
                Enable WhatsApp orders and save the client defaults before linking a number.
              </p>
            )}
            <fieldset className="min-w-0 space-y-4" disabled={!data.settings?.enabled}>
              <div className="grid gap-3 md:grid-cols-2">
                <label className="font-medium">
                  Staff member
                  <select required name="userId" defaultValue="" className={field}>
                    <option value="">Select user</option>
                    {data.users.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="font-medium">
                  WhatsApp number with country code
                  <input required name="phone" type="tel" placeholder="+91 …" className={field} />
                </label>
              </div>
              <DefaultFields data={data} sender />
              <button className={primary}>Generate linking code</button>
            </fieldset>
            {message('add')}
            {code && (
              <div role="status" className="bg-emerald-50 rounded-lg p-4">
                Share this message privately with the selected staff member. They must send it from their
                WhatsApp number to Scan2Ship {data.number} within 15 minutes.
                <code className="block select-all break-all py-2">{code}</code>
              </div>
            )}
          </form>
        </fieldset>
      )}
    </section>
  )
}
