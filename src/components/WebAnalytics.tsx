'use client'

import { Analytics, type BeforeSendEvent } from '@vercel/analytics/next'

// Keep shipment lookups and account identifiers out of analytics URLs.
function redact(event: BeforeSendEvent) {
  try {
    const url = new URL(event.url, window.location.origin)
    if (url.pathname === '/debug-auth') return null
    const path = url.pathname
      .replace(/^\/tracking\/[1-9]\d{3}$/, '/tracking/[code]')
      .replace(/^(\/view-orders|\/admin\/(?:settings\/|analytics\/)?clients)\/[^/]+/, '$1/[id]')
      .replace(/^\/admin\/users\/[^/]+\/edit$/, '/admin/users/[id]/edit')
    return { ...event, url: url.origin + path }
  } catch {
    return null
  }
}

export default function WebAnalytics() {
  return <Analytics beforeSend={redact} />
}
