import { NextRequest, NextResponse } from 'next/server'
import { authorizeUser, PermissionLevel, UserRole } from '@/lib/auth-middleware'
import { applySecurityMiddleware } from '@/lib/security-middleware'
import { trackingMobile } from '@/lib/tracking-mobile'

export const headers = { 'Cache-Control': 'private, no-store' }

type StaffLookup =
  | { response: NextResponse }
  | { clientId: string; mobile: string; body: Record<string, unknown> }

// Tracking alone is client-wide, including for child users. Never accept
// a client, pickup location or credential from the caller.
export async function staffTrackingRequest(request: NextRequest): Promise<StaffLookup> {
  const blocked = await applySecurityMiddleware(request, new NextResponse(), {
    rateLimit: 'api', cors: request.headers.get('sec-fetch-site') !== 'same-origin',
  })
  if (blocked) return { response: blocked }
  const auth = await authorizeUser(request, {
    requiredRole: UserRole.CHILD_USER,
    requiredPermissions: [PermissionLevel.READ],
    requireActiveUser: true,
    requireActiveClient: true,
  })
  if (!auth.user) return { response: auth.response }
  const { clientId } = auth.user
  if (!clientId || clientId !== auth.user.client.id) {
    return { response: NextResponse.json({ error: 'Client access denied.' }, { status: 403, headers }) }
  }
  const body = await request.json().catch(() => null)
  const mobile = trackingMobile(body?.mobile)
  if (!mobile) {
    return { response: NextResponse.json({ error: 'Enter a valid 10-digit mobile number.' }, { status: 400, headers }) }
  }
  return { clientId, mobile, body }
}
