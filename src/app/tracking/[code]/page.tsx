import { notFound } from 'next/navigation'
import { isTrackingAwb, isTrackingCode } from '@/lib/tracking-mobile'
import { resolveTrackingClient } from '@/lib/tracking-client'
import { trackingOtpEnabled, trackingRememberDays } from '@/lib/tracking-otp-config'
import ShipmentTracking from './ShipmentTracking'
import TrackingForm from '../TrackingForm'

export const dynamic = 'force-dynamic'
export const metadata = {
  title: 'Track Your Orders',
  description: 'View the latest shipment tracking updates.',
  referrer: 'no-referrer',
  robots: { index: false, follow: false },
}

type PageProps = {
  params: Promise<{ code: string }>
  searchParams: Promise<{ awb?: string | string[] }>
}

export default async function ClientTrackingPage({ params, searchParams }: PageProps) {
  const [{ code }, { awb }] = await Promise.all([params, searchParams])
  if (awb !== undefined) {
    if (!isTrackingAwb(awb) || !isTrackingCode(code)) notFound()
    return <ShipmentTracking key={code + ':' + awb} trackingCode={code} awb={awb} />
  }
  if (!(await resolveTrackingClient(code))) notFound()
  if (!trackingOtpEnabled()) {
    return <main className="p-8 text-center">WhatsApp verification is temporarily unavailable. Please try again later.</main>
  }

  return <TrackingForm key={code} trackingCode={code} requireOtp rememberDays={trackingRememberDays()} />
}
