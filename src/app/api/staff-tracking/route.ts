import { NextRequest, NextResponse } from 'next/server'
import { staffTrackingRequest, headers } from './request'
import { trackingOrderGroups } from '../tracking/order-groups'

export async function POST(request: NextRequest) {
  try {
    const access = await staffTrackingRequest(request)
    if ('response' in access) return access.response
    const { clientId, mobile, body } = access
    if (body.reference != null || (body.view != null && body.view !== 'orders')) {
      return NextResponse.json({ error: 'Only mobile order lookup is supported.' }, { status: 400, headers })
    }
    return await trackingOrderGroups(mobile, body.page ?? 1, { clientId })
  } catch {
    return NextResponse.json({ error: 'Unable to look up tracking right now.' }, { status: 500, headers })
  }
}
