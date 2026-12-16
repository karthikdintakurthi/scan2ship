'use client'

import Link from 'next/link'
import { useEffect, useState, type FormEvent } from 'react'
import { useAuth } from '@/contexts/AuthContext'
import { clearCourierServiceCache } from '@/lib/courier-service-config'
import type { dtdc_accounts } from '@prisma/client'

type Account = Omit<dtdc_accounts, 'credentials'> & { hasTrackingToken: boolean }
type Client = {
  companyName: string
  phone: string | null
  address: string | null
  city: string | null
  state: string | null
  pincode: string | null
  pickup_locations: { value: string; label: string }[]
  dtdc_accounts: Account[]
}
const input = 'mt-1 block w-full rounded-md border border-gray-300 bg-white px-3 py-2 focus:ring-2 focus:ring-blue-500'
const grid = 'grid gap-4 sm:grid-cols-2 lg:grid-cols-3'
const panel = 'space-y-4 rounded-xl border border-gray-200 bg-white p-6 shadow-sm'

async function api(suffix = '', body?: object) {
  const response = await fetch('/api/admin/dtdc' + suffix, {
    headers: { Authorization: 'Bearer ' + localStorage.getItem('authToken'), 'Content-Type': 'application/json' },
    method: body ? 'PUT' : 'GET', body: JSON.stringify(body), cache: 'no-store'
  })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || 'Could not load DTDC settings.')
  return data
}

export default function DtdcSettings() {
  const { currentUser } = useAuth()
  const allowed = ['super_admin', 'master_admin'].includes(currentUser?.role || '')
  const [clients, setClients] = useState<{id: string; companyName: string}[]>([])
  const [clientId, setClientId] = useState('')
  const [client, setClient] = useState<Client>()
  const [pickup, setPickup] = useState('')
  const [production, setProduction] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const [revision, setRevision] = useState(0)
  const account = client?.dtdc_accounts.find(a => a.pickup === pickup && a.production === production)
  const active = client?.dtdc_accounts.find(a => a.pickup === pickup && a.enabled)

  useEffect(() => {
    if (!allowed) return
    let cancelled = false
    api().then(data => {
      if (cancelled) return
      setClients(data.clients)
      setClientId(new URLSearchParams(window.location.search).get('clientId') || '')
    }).catch(e => { if (!cancelled) setError(e.message) })
    return () => { cancelled = true }
  }, [allowed])

  useEffect(() => {
    if (!allowed || !clientId) return
    let cancelled = false
    api('?clientId=' + encodeURIComponent(clientId)).then((data: Client) => {
      if (cancelled) return
      setClient(data)
      setPickup(data.pickup_locations[0]?.value || '')
    }).catch(e => { if (!cancelled) setError(e.message) })
    return () => { cancelled = true }
  }, [clientId, allowed])

  function resetMessage() {
    setSaved(false)
    setError('')
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    resetMessage()
    setSaving(true)
    try {
      await api('', { ...Object.fromEntries(form), clientId, pickup, production,
        enabled: form.has('enabled'), riskSurcharge: form.has('riskSurcharge') })
      clearCourierServiceCache()
      setClient(await api('?clientId=' + encodeURIComponent(clientId)))
      setRevision(n => n + 1)
      setSaved(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save DTDC settings.')
    } finally {
      setSaving(false)
    }
  }

  if (!currentUser) return null
  if (!allowed) return <p className="p-8">Super admin access required.</p>

  function field(name: string, label: string, value?: string | null, secret = false) {
    const hasSavedValue = secret && (name === 'trackingToken' ? account?.hasTrackingToken : Boolean(account))
    return <label className="block">{label}
      <input className={input} name={name} defaultValue={value || ''} required={!hasSavedValue}
        type={secret ? 'password' : 'text'} autoComplete={secret ? 'new-password' : 'off'}
        placeholder={hasSavedValue ? 'Saved · leave blank to keep' : undefined} />
    </label>
  }

  return <main className="mx-auto max-w-5xl space-y-6 px-4 py-8 text-sm font-medium text-gray-800">
    <Link href="/admin" className="text-blue-700">← Admin dashboard</Link>
    <h1 className="text-3xl font-bold">DTDC API</h1>
    <fieldset disabled={saving} className={panel}>
      <div className={grid}>
        <label>Client
          <select className={input} value={clientId} onChange={e => {
            resetMessage(); setClient(undefined); setPickup(''); setProduction(false); setClientId(e.target.value)
          }}>
            <option value="">Choose a client</option>
            {clients.map(c => <option key={c.id} value={c.id}>{c.companyName}</option>)}
          </select>
        </label>
        <label>Pickup location
          <select className={input} disabled={!client} value={pickup}
            onChange={e => { resetMessage(); setPickup(e.target.value); setProduction(false) }}>
            {client?.pickup_locations.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
          </select>
        </label>
        <label>Environment
          <select className={input} value={production ? 'live' : 'test'}
            onChange={e => { resetMessage(); setProduction(e.target.value === 'live') }}>
            <option value="test">Staging</option><option value="live">Production</option>
          </select>
        </label>
      </div>
      {client && !pickup && <p>Add a pickup location in the client settings first.</p>}
      {pickup && <p>Current booking mode · {active ? active.production ? 'Production' : 'Staging' : 'Disabled'}</p>}
    </fieldset>
    {client && pickup && <form key={JSON.stringify([clientId, pickup, production, revision])} onChange={resetMessage}
      onSubmit={save} className="space-y-5">
      <fieldset className={panel} disabled={saving}>
        <h2 className="text-lg font-semibold">Booking and tracking credentials</h2>
        <div className={grid}>
          {field('apiKey', 'Booking API key', '', true)}
          {field('trackingToken', 'Tracking token', '', true)}
          {field('customerCode', 'Customer code', account?.customerCode)}
          {field('serviceType', 'Contracted service type ID', account?.serviceType)}
          {field('commodity', 'Commodity ID or name', account?.commodity)}
        </div>
        <p className="font-normal text-gray-600">Paste the tracking token exactly as DTDC issued it, without a Bearer prefix.</p>
        <label className="block"><input type="checkbox" name="riskSurcharge" defaultChecked={account?.riskSurcharge} /> Apply risk surcharge</label>
      </fieldset>
      <fieldset className={panel} disabled={saving}>
        <h2 className="text-lg font-semibold">Sender at this pickup location</h2>
        <div className={grid}>
          {field('senderName', 'Sender name', account?.senderName ?? client.companyName)}
          {field('phone', 'Phone (10 digits)', account?.phone ?? client.phone)}
          {field('address', 'Street address', account?.address ?? client.address)}
          {field('city', 'City', account?.city ?? client.city)}
          {field('state', 'State', account?.state ?? client.state)}
          {field('pincode', 'Pincode', account?.pincode ?? client.pincode)}
        </div>
      </fieldset>
      <div className={panel}>
        <label className="block"><input type="checkbox" name="enabled" defaultChecked={account?.enabled} />
          {' '}Enable DTDC API for this pickup in {production ? 'production (real bookings)' : 'staging (test bookings)'}
        </label>
        <p className="font-normal text-gray-600">Enabling one environment switches off the other for new bookings. Existing orders keep their original tracking account.</p>
        <button disabled={saving} className="rounded-md bg-blue-700 px-5 py-2 text-white disabled:opacity-50">
          {saving ? 'Saving…' : 'Save DTDC settings'}
        </button>
      </div>
    </form>}
    {saved && <p role="status" className="text-green-700">DTDC settings saved.</p>}
    {error && <p role="alert" className="text-red-700">{error}</p>}
  </main>
}
