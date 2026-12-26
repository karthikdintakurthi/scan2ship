import { NextRequest, NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { authorizeUser, PermissionLevel, UserRole } from '@/lib/auth-middleware'
import { orderAccessScope } from '@/lib/order-access'
import { prisma } from '@/lib/prisma'
import { applySecurityMiddleware } from '@/lib/security-middleware'
import { waybillFormats, type PrintLabel } from '@/lib/waybill-print'
import { latestPrint, printHistory } from '@/lib/waybill-print-query'

async function authorize(request: NextRequest, permission: PermissionLevel) {
  const response = await applySecurityMiddleware(request, new NextResponse(), {
    rateLimit: 'api',
    cors: true,
    securityHeaders: true,
  })
  if (response) return { response, user: null }
  return authorizeUser(request, {
    requiredRole: UserRole.CHILD_USER,
    requiredPermissions: [permission],
    requireActiveUser: true,
    requireActiveClient: true,
  })
}

function validIds(ids: number[]) {
  return (
    ids.length > 0 &&
    ids.length <= 500 &&
    new Set(ids).size === ids.length &&
    ids.every((id) => Number.isInteger(id) && id > 0 && id <= 2147483647)
  )
}

function error(message: string, status: number) {
  return NextResponse.json({ error: message }, { status })
}

// Refresh the selected orders immediately before printing, including prints from other devices.
export async function GET(request: NextRequest) {
  try {
    const { user, response } = await authorize(request, PermissionLevel.READ)
    if (response) return response
    const params = request.nextUrl.searchParams
    const ids = (params.get('ids') || '').split(',').map(Number)
    const history = params.get('history') === 'true'
    if (!validIds(ids) || (history && ids.length !== 1)) return error('Invalid selection', 400)
    const orders = await prisma.orders.findMany({
      where: { ...(await orderAccessScope(user!)), id: { in: ids } },
      select: {
        id: true,
        waybillRevision: true,
        waybillPrintCount: true,
        waybillPrints: history ? printHistory : latestPrint,
      },
    })
    if (orders.length !== ids.length) return error('Order unavailable', 404)
    return NextResponse.json(orders, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch {
    return error('Unable to check print history', 500)
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authorize(request, PermissionLevel.WRITE)
    if (auth.response) return auth.response
    const user = auth.user!
    const body = await request.json().catch(() => null)
    const { batchId, format, labels } = body || {}
    if (
      typeof batchId !== 'string' ||
      !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(batchId) ||
      typeof format !== 'string' ||
      !Object.hasOwn(waybillFormats, format) ||
      !Array.isArray(labels) ||
      !validIds(labels.map((label) => label?.id)) ||
      !labels.every((label) => Number.isSafeInteger(label.revision) && label.revision >= 0)
    ) {
      return error('Invalid confirmation', 400)
    }

    const requested = new Map<number, number>(labels.map((label: PrintLabel) => [label.id, label.revision]))
    const scope = await orderAccessScope(user)
    const actor = await prisma.users.findUniqueOrThrow({ where: { id: user.id }, select: { name: true } })
    // The snapshot and counter update must agree. A concurrent edit rolls back this
    // transaction. Retrying the same batch cannot increment any counter twice.
    const result = await prisma.$transaction(
      async (tx) => {
        const orders = await tx.orders.findMany({
          where: { ...scope, id: { in: [...requested.keys()] } },
          select: { id: true, waybillRevision: true },
          orderBy: { id: 'asc' },
        })
        if (orders.length !== requested.size) return null
        const current = orders.filter((order) => order.waybillRevision === requested.get(order.id))
        if (current.length) {
          const added = await tx.waybill_prints.createManyAndReturn({
            data: current.map((order) => ({
              orderId: order.id,
              revision: order.waybillRevision,
              batchId,
              format,
              userId: user.id,
              userName: actor.name,
            })),
            skipDuplicates: true,
            select: { orderId: true },
          })
          if (added.length) {
            await tx.orders.updateMany({
              where: { ...scope, id: { in: added.map((event) => event.orderId) } },
              data: { waybillPrintCount: { increment: 1 } },
            })
          }
        }
        return {
          confirmed: current.map((order) => order.id),
          changed: orders
            .filter((order) => order.waybillRevision !== requested.get(order.id))
            .map((order) => order.id),
        }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    )
    return result ? NextResponse.json(result) : error('Order unavailable', 404)
  } catch (cause) {
    if (cause instanceof Prisma.PrismaClientKnownRequestError && cause.code === 'P2034') {
      return error('Orders changed during confirmation. Please retry.', 409)
    }
    return error('Unable to record print confirmation', 500)
  }
}
