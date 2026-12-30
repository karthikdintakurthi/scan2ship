export const alertStatuses = ['accepted', 'sent', 'delivered', 'read', 'failed', 'queued', 'sending', 'rejected', 'skipped', 'unknown'] as const

export function validOrderId(value: string) {
  return /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 2147483647
}

function validDay(value: string) {
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value + 'T00:00:00Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

export function parseAlertFilters(params: URLSearchParams) {
  const orderId = params.get('orderId')?.trim().replace(/^#/, '')
  const clientId = params.get('clientId')
  const status = params.get('status')
  const from = params.get('from')
  const to = params.get('to')
  if (params.has('orderId') && (!orderId || !validOrderId(orderId))) {
    return { error: 'Enter a valid order ID, such as 228000 or #228000.' }
  }
  if (clientId !== null && (!clientId.trim() || clientId.length > 255)) {
    return { error: 'Choose a valid client.' }
  }
  if (status !== null && !alertStatuses.some((value) => value === status)) {
    return { error: 'Choose a valid alert status.' }
  }
  if ((from !== null && !validDay(from)) || (to !== null && !validDay(to))) {
    return { error: 'Enter a valid date.' }
  }
  if (from && to && from > to) return { error: 'The start date must be on or before the end date.' }

  // Use the same India calendar days as the table, regardless of browser or server time zone.
  const start = (date: string) => new Date(date + 'T00:00:00+05:30')
  return {
    where: {
      ...(orderId && { orderId: Number(orderId) }),
      ...(clientId && { clientId }),
      ...(status && { state: status }),
      ...(from || to
        ? {
            createdAt: {
              ...(from && { gte: start(from) }),
              ...(to && { lt: new Date(start(to).getTime() + 86400000) }),
            },
          }
        : {}),
    },
  }
}
