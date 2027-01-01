import type { NextRequest } from 'next/server'
import { resolveTrackingClient } from '@/lib/tracking-client'
import { verifiedTrackingMobile } from '@/lib/tracking-otp'
import { trackingOtpEnabled } from '@/lib/tracking-otp-config'

// Apply the same access check before returning orders or querying a carrier.
export async function publicTrackingAccess(request: NextRequest, mobile: string, code: unknown) {
  const client = await resolveTrackingClient(code)
  if (client === null) return null
  if (client) {
    if (!trackingOtpEnabled() || !(await verifiedTrackingMobile(request, mobile, client))) return null
    return client
  }
  if (trackingOtpEnabled() && !(await verifiedTrackingMobile(request, mobile))) return null
  return 'public' as const
}
