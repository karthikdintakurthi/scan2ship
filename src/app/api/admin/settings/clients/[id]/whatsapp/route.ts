import { NextRequest, NextResponse } from 'next/server'
import { authorizeUser, PermissionLevel, UserRole } from '@/lib/auth-middleware'
import { prisma } from '@/lib/prisma'
import { applySecurityMiddleware } from '@/lib/security-middleware'
import { configured } from '@/lib/whatsapp/meta'
import { getWhatsAppSettings, saveWhatsAppSettings } from '@/lib/whatsapp/settings'

const fail = (error: string, status: number) => NextResponse.json({ error }, { status })

async function handle(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const blocked = await applySecurityMiddleware(req, new NextResponse(), {
      rateLimit: 'api',
      cors: true,
      securityHeaders: true,
    })
    if (blocked) return blocked
    const write = req.method === 'POST'
    const auth = await authorizeUser(req, {
      requiredRole: UserRole.MASTER_ADMIN,
      requiredPermissions: [write ? PermissionLevel.WRITE : PermissionLevel.READ],
    })
    if (!auth.user) return auth.response
    if (!configured()) return fail('WhatsApp is not configured on this server.', 503)
    const { id: clientId } = await params
    const client = await prisma.clients.findUnique({ where: { id: clientId }, select: { id: true } })
    if (!client) return fail('Client not found', 404)
    if (!write) {
      return NextResponse.json(await getWhatsAppSettings(client.id), {
        headers: { 'Cache-Control': 'private, no-store' },
      })
    }
    if (!req.headers.get('authorization')?.startsWith('Bearer ')) return fail('Sign in again', 401)
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('Invalid settings', 400)
    return await saveWhatsAppSettings(client.id, body)
  } catch {
    return fail('Could not process WhatsApp settings. Refresh and try again.', 500)
  }
}

export const GET = handle
export const POST = handle
