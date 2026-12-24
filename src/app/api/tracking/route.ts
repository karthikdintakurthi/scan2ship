import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { applySecurityMiddleware } from '@/lib/security-middleware'

export async function POST(request: NextRequest) {
  try {
    const blocked = await applySecurityMiddleware(request, new NextResponse(), { rateLimit: 'api' })
    if (blocked) return blocked
    const body = await request.json().catch(() => null)
    const mobile = typeof body?.mobile === 'string' ? body.mobile.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '') : ''
    const reference = typeof body?.reference === 'string' ? body.reference.trim() : ''
    if (!/^[6-9]\d{9}$/.test(mobile) || !reference || reference.length > 128) {
      return NextResponse.json({ error: 'Enter your mobile number and order reference or tracking number.' }, { status: 400 })
    }

    // Never enumerate the order history of a phone number. Ambiguous matches require a more specific reference.
    const matches = await prisma.orders.findMany({
      where: { AND: [
        { OR: [{ mobile }, { reseller_mobile: mobile }] },
        { OR: [{ reference_number: reference }, { tracking_id: reference }] }
      ] },
      select: {
        courier_service: true, tracking_id: true, tracking_status: true, created_at: true,
        clients: { select: { companyName: true } }
      },
      take: 2
    })
    if (matches.length !== 1) {
      return NextResponse.json({ error: 'No unique match. Check the mobile number and full reference or tracking number.' }, { status: 404 })
    }
    const { clients, ...order } = matches[0]
    return NextResponse.json({ success: true, data: { ...order, clientName: clients.companyName } },
      { headers: { 'Cache-Control': 'private, no-store' } })
  } catch {
    return NextResponse.json({ error: 'Unable to look up tracking right now.' }, { status: 500 })
  }
}
