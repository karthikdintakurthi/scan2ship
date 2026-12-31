import { trackingOtpEnabled, trackingRememberDays } from '@/lib/tracking-otp-config'
import TrackingForm from './TrackingForm'

export const dynamic = 'force-dynamic'

export default function TrackingPage() {
  return <TrackingForm requireOtp={trackingOtpEnabled()} rememberDays={trackingRememberDays()} />
}
