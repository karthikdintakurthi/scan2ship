'use client'

import { useState } from 'react'
import { useAuth } from '@/contexts/AuthContext'
import { clientTrackingUrl } from '@/lib/tracking-mobile'

export function StaffTrackingLink() {
  const { currentClient } = useAuth()
  if (!currentClient?.isActive || !currentClient.trackingCode) return null
  return <TrackingLink key={currentClient.id} code={currentClient.trackingCode} />
}

export default function TrackingLink({ code }: { code: number }) {
  const [status, setStatus] = useState('')
  const url = clientTrackingUrl(code)
  if (!url) return null

  async function copy(link: string) {
    try {
      await navigator.clipboard.writeText(link)
      setStatus('Copied')
    } catch {
      setStatus('Select the link to copy it manually.')
    }
  }

  return (
    <div className="mt-3 text-sm">
      <div className="font-medium text-gray-700">Customer tracking link</div>
      <a href={url} target="_blank" rel="noopener noreferrer" className="select-all text-blue-700 underline">
        {url}
      </a>
      <button type="button" onClick={() => void copy(url)} className="ml-3 font-medium text-blue-700">
        Copy link
      </button>
      <span className="ml-2 text-gray-600" aria-live="polite">{status}</span>
    </div>
  )
}
