import { postCancellation, type CancellationResult } from '@/lib/carrier-cancellation'
import { prisma } from '@/lib/prisma'
import { readCredentials } from './credentials'

export async function cancelDtdc(orderId: number, clientId: string, pickup: string, awb: string,
  requiresBooking: boolean): Promise<CancellationResult> {
  const booking = await prisma.dtdc_bookings.findUnique({
    where: { orderId }, select: { awb: true, account: true }
  })
  if (booking && (booking.account.clientId !== clientId || booking.account.pickup !== pickup || booking.awb !== awb)) {
    return { success: false, error: 'The DTDC booking does not match the client, pickup and tracking number.' }
  }
  // Never send a linked shipment to another account after an environment switch.
  if (requiresBooking && !booking) {
    return { success: false, error: 'The original DTDC API booking could not be verified.' }
  }
  const account = booking?.account ?? await prisma.dtdc_accounts.findFirst({
    where: { clientId, pickup, enabled: true }
  })
  if (!account) return { success: false, error: 'No DTDC account is enabled for this pickup.' }

  let key: string
  try {
    key = readCredentials(account).apiKey
  } catch {
    return { success: false, error: 'Unable to read the DTDC booking credentials. Contact your super admin.' }
  }
  const host = account.production ? 'https://pxapi.dtdc.in' : 'https://alphademodashboardapi.shipsy.io'
  return postCancellation({
    carrier: 'DTDC', url: host + '/api/customer/integration/consignment/cancel', key,
    payload: { AWBNo: [awb], customerCode: account.customerCode },
    confirmed: reply => {
      const items = reply.successConsignments
      const noFailures = [reply.failedConsignments, reply.failureConsignments, reply.errors]
        .every(list => list == null || (Array.isArray(list) && list.length === 0))
      return reply.status === 'OK' && reply.success === true && !reply.error && noFailures &&
        Array.isArray(items) && items.length === 1 && items[0]?.success === true && items[0].reference_number === awb
    }
  })
}
