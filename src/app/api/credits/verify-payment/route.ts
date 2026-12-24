import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { applySecurityMiddleware } from '@/lib/security-middleware'
import { authorizeUser, UserRole, PermissionLevel } from '@/lib/auth-middleware'

// Retain the existing payment submission URL. Only the review endpoint posts credits.
export async function POST(request: NextRequest) {
  try {
    const blocked = await applySecurityMiddleware(request, new NextResponse(), { rateLimit: 'api' })
    if (blocked) return blocked
    const auth = await authorizeUser(request, {
      requiredRole: UserRole.USER, requiredPermissions: [PermissionLevel.WRITE]
    })
    if (!auth.user) return auth.response
    const { clientId, id: requesterId, email: requesterEmail } = auth.user
    const body = request.headers.get('content-type')?.includes('multipart/form-data')
      ? Object.fromEntries(await request.formData())
      : await request.json().catch(() => null)
    const transactionRef = typeof body?.transactionRef === 'string' ? body.transactionRef.trim() : ''
    const utrNumber = typeof body?.utrNumber === 'string'
      ? body.utrNumber.toUpperCase().replace(/[\s-]/g, '').replace(/^UTR(?=\d)/, '') : ''
    const amount = typeof body?.amount === 'string' && /^\d+$/.test(body.amount) ? Number(body.amount) : body?.amount
    if (!/^[\w.-]{1,128}$/.test(transactionRef) || !/^[A-Z0-9]{6,64}$/.test(utrNumber) ||
        !Number.isSafeInteger(amount) || amount < 1 || amount > 2147483647 ||
        (body?.extractedAmount != null && Number(body.extractedAmount) !== amount)) {
      return NextResponse.json({ error: 'Check the amount, transaction reference and UTR.' }, { status: 400 })
    }

    // Older posted recharges stored the UTR in the description.
    const posted = await prisma.credit_transactions.findFirst({
      where: { type: 'ADD', OR: [
        { utrNumber }, { description: { contains: 'UTR: ' + utrNumber + ' |', mode: 'insensitive' } },
        { description: { contains: 'UTR: UTR' + utrNumber + ' |', mode: 'insensitive' } },
        { description: { startsWith: 'Credit recharge via UPI - ' + transactionRef + ' |' } }
      ] }, select: { id: true }
    })
    if (posted) return NextResponse.json({ error: 'Payment already processed.' }, { status: 409 })
    const entry = await prisma.credit_recharge_requests.create({
      data: { clientId, requesterId, requesterEmail, transactionRef, utrNumber, paymentKey: utrNumber, amount },
      select: { id: true, status: true }
    })
    return NextResponse.json({ success: true, ...entry, message: 'Recharge submitted for approval.' }, { status: 202 })
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') {
      return NextResponse.json({ error: 'Payment already submitted. Check your recharge history.' }, { status: 409 })
    }
    return NextResponse.json({ error: 'Could not submit the recharge request.' }, { status: 500 })
  }
}

export async function GET(request: NextRequest) {
  const blocked = await applySecurityMiddleware(request, new NextResponse(), { rateLimit: 'api' })
  if (blocked) return blocked
  const auth = await authorizeUser(request, {
    requiredRole: UserRole.USER, requiredPermissions: [PermissionLevel.READ]
  })
  if (!auth.user) return auth.response
  const requests = await prisma.credit_recharge_requests.findMany({
    where: { clientId: auth.user.clientId, requesterId: auth.user.id },
    select: { id: true, amount: true, utrNumber: true, status: true, createdAt: true, reviewedAt: true, reason: true },
    orderBy: { createdAt: 'desc' }, take: 20
  })
  return NextResponse.json({ requests }, { headers: { 'Cache-Control': 'private, no-store' } })
}
