import TrackingForm from '../tracking/TrackingForm'

export const metadata = {
  title: 'Staff tracking | Scan2Ship',
  robots: { index: false, follow: false },
}

export default function StaffTrackingPage() {
  return <TrackingForm requireOtp={false} rememberDays={0} staff />
}
