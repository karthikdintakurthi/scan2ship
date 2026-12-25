import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { applySecurityMiddleware } from '@/lib/security-middleware'

export async function POST(request: NextRequest) {
  try {
    const blocked = await applySecurityMiddleware(request, new NextResponse(), { rateLimit: 'api' })
    if (blocked) return blocked
    const body = await request.json().catch(() => null)
    const mobile = typeof body?.mobile === 'string' ? body.mobile.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '') : ''
    if (!/^[6-9]\d{9}$/.test(mobile)) {
      return NextResponse.json({ error: 'Enter a valid 10-digit mobile number.' }, { status: 400 })
    }
    const reference = body.reference ?? ''
    if (typeof reference !== 'string' || reference.trim().length > 128) {
      return NextResponse.json({ error: 'Enter a valid order reference or tracking number of up to 128 characters.' }, { status: 400 })
    }

    const identifier = reference.trim()
    const phoneMatch = { OR: [{ mobile }, { reseller_mobile: mobile }] }
    const summary = { courier_service: true, tracking_status: true, created_at: true } as const
    const headers = { 'Cache-Control': 'private, no-store' }

    // A phone number alone should not expose order history, merchant names or waybills.
    if (!identifier) {
      const latest = await prisma.orders.findFirst({
        where: phoneMatch,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        select: summary
      })
      if (!latest) {
        return NextResponse.json({ error: 'No order found. Check the mobile number.' }, { status: 404 })
      }
      return NextResponse.json({ success: true, data: latest }, { headers })
    }

    const matches = await prisma.orders.findMany({
      where: { AND: [
        phoneMatch,
        { OR: [{ reference_number: identifier }, { tracking_id: identifier }] }
      ] },
      select: {
        ...summary, tracking_id: true,
        clients: { select: { companyName: true } }
      },
      take: 2
    })
    if (matches.length !== 1) {
      return NextResponse.json({ error: 'No unique match. Check the mobile number and full reference or tracking number.' }, { status: 404 })
    }
    const { clients, ...order } = matches[0]
    return NextResponse.json({ success: true, data: { ...order, clientName: clients.companyName } }, { headers })
  } catch {
    return NextResponse.json({ error: 'Unable to look up tracking right now.' }, { status: 500 })
  }
}
