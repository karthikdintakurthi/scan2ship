import { NextRequest, NextResponse } from 'next/server'
import { authorizeSuperAdmin } from '@/lib/auth-middleware'
import { applySecurityMiddleware } from '@/lib/security-middleware'
import { CreditService } from '@/lib/credit-service'
import { prisma } from '@/lib/prisma'

export async function GET(request: NextRequest) {
  const blocked = await applySecurityMiddleware(request, new NextResponse(), { rateLimit: 'api' })
  if (blocked) return blocked
  const auth = await authorizeSuperAdmin(request)
  if (!auth.user) return auth.response
  const requests = await prisma.credit_recharge_requests.findMany({
    where: { status: 'pending' },
    select: {
      id: true, amount: true, requesterId: true, requesterEmail: true, transactionRef: true,
      utrNumber: true, createdAt: true, clients: { select: { companyName: true, email: true } }
    },
    orderBy: { createdAt: 'asc' }
  })
  return NextResponse.json({ requests }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function POST(request: NextRequest) {
  const blocked = await applySecurityMiddleware(request, new NextResponse(), { rateLimit: 'api' })
  if (blocked) return blocked
  const auth = await authorizeSuperAdmin(request)
  if (!auth.user) return auth.response
  const reviewerId = auth.user.id
  const { id, decision, reason } = await request.json().catch(() => null) ?? {}
  if (typeof id !== 'string' || !id || !['approved', 'rejected'].includes(decision) ||
      (decision === 'rejected' && (typeof reason !== 'string' || !reason.trim() || reason.length > 500))) {
    return NextResponse.json({ error: 'Choose a decision and include a reason for rejection.' }, { status: 400 })
  }
  try {
    const result = await prisma.$transaction(async tx => {
      // PostgreSQL rechecks this predicate after waiting on another reviewer.
      const claimed = await tx.credit_recharge_requests.updateMany({
        where: { id, status: 'pending', requesterId: { not: reviewerId } },
        data: {
          status: decision, reviewerId, reviewedAt: new Date(),
          ...(decision === 'rejected' && { reason: reason.trim(), paymentKey: null })
        }
      })
      if (!claimed.count) return false
      if (decision === 'approved') {
        const entry = await tx.credit_recharge_requests.findUniqueOrThrow({
          where: { id }, include: { clients: { select: { companyName: true } } }
        })
        await CreditService.postCredit(tx, {
          clientId: entry.clientId, amount: entry.amount, clientName: entry.clients.companyName,
          userId: reviewerId, utrNumber: entry.utrNumber,
          description: `Credit recharge via UPI - ${entry.transactionRef} | UTR: ${entry.utrNumber}`
        })
      }
      return true
    })
    if (!result) return NextResponse.json({ error: 'This request is no longer pending or needs another reviewer.' }, { status: 409 })
    return NextResponse.json({ success: true, status: decision })
  } catch {
    return NextResponse.json({ error: 'Could not save this decision. Refresh the queue before retrying.' }, { status: 500 })
  }
}
