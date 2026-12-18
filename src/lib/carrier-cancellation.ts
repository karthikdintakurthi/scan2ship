export type CancellationResult =
  | { success: true; message: string }
  | { success: false; error: string }

type Reply = Record<string, unknown>

function reason(value: unknown, depth = 0): string {
  if (typeof value === 'string') return value.trim()
  if (!value || typeof value !== 'object' || depth >= 4) return ''
  const fields = ['failedConsignments', 'failureConsignments', 'error', 'reason', 'error_message',
    'errorMessage', 'remark', 'remarks', 'rmk', 'message', 'errors', 'successConsignments']
  const candidates = Array.isArray(value) ? value.slice(0, 5) : fields.map(field => (value as Reply)[field])
  for (const candidate of candidates) {
    const text = reason(candidate, depth + 1)
    if (text && !/^(ok|success|true|false)$/i.test(text)) return text
  }
  return ''
}

// Cancellation is a side effect. Never retry automatically or accept HTTP 200 alone.
export async function postCancellation(options: {
  carrier: 'DTDC' | 'Delhivery'
  url: string
  key: string
  payload: Reply
  confirmed: (reply: Reply) => boolean
}): Promise<CancellationResult> {
  const { carrier, url, key, payload, confirmed } = options
  const failure = (detail: string): CancellationResult => ({
    success: false, error: carrier + ' cancellation failed. ' + detail
  })
  if (!key?.trim()) return failure('No API key is configured for this pickup.')
  if (!url.startsWith('https://')) return failure('A secure carrier endpoint is required.')
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' }
    if (carrier === 'DTDC') headers['api-key'] = key
    else headers.Authorization = 'Token ' + key
    const response = await fetch(url, {
      method: 'POST', headers, body: JSON.stringify(payload),
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(12000)
    })
    if (response.status === 401 || response.status === 403) {
      return failure('The carrier rejected the pickup credentials. Contact your super admin.')
    }
    const reply = await response.json().catch(() => null)
    if (response.ok && reply && confirmed(reply)) {
      return { success: true, message: carrier + ' confirmed cancellation.' }
    }
    // Do not expose raw response bodies, request headers or credentials to the client.
    let detail = reason(reply).replaceAll(key, '[redacted]')
    if (typeof payload.customerCode === 'string' && payload.customerCode) {
      detail = detail.replaceAll(payload.customerCode, '[redacted]')
    }
    if (detail && !/[<>{}]|https?:|api[_ -]?key|authorization|bearer |password|token|stack trace|successfully|has been cancell?ed/i.test(detail)) {
      return failure(detail.replace(/\s+/g, ' ').slice(0, 240))
    }
    return failure('The carrier did not confirm this waybill (HTTP ' + response.status + '). Check the shipment before retrying.')
  } catch {
    return failure('No confirmation received. Check the shipment with the carrier before retrying.')
  }
}
