import { prisma } from '@/lib/prisma'
import { trackDtdc, TrackingError } from './tracking'

// Call only after checking access to the order. Use the stored shipment details.
export async function trackDtdcOrder(orderId: number, clientId: string, pickup: string, awb: string) {
  // A linked booking keeps its original environment even when new bookings switch.
  // Manual slips have no booking, so resolve the active account for this pickup.
  const booking = await prisma.dtdc_bookings.findUnique({
    where: { orderId, account: { clientId } },
    select: { awb: true, account: true }
  })
  if (booking && (booking.awb !== awb || booking.account.pickup !== pickup)) {
    throw new TrackingError('The tracking number or pickup differs from the DTDC booking.', 409)
  }
  const account = booking?.account ?? await prisma.dtdc_accounts.findFirst({
    where: { clientId, pickup, enabled: true }
  })
  if (!account) {
    throw new TrackingError('Ask a super admin to enable DTDC tracking for this pickup location.', 422)
  }
  return trackDtdc(account, awb)
}
