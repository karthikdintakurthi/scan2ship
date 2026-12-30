import { timingSafeEqual } from 'node:crypto'
import { configured, ingest, validSignature } from '@/lib/whatsapp/meta'
import { notificationRoute } from '@/lib/whatsapp/customer-templates'
import { notifyWorker } from '@/lib/whatsapp/queue'

export async function GET(req: Request) {
  // Meta can verify ownership before messaging is enabled. POST still requires
  // a configured route and valid signature, even for delivery receipts.
  const token = process.env.WA_VERIFY
  if (!token?.trim()) return new Response(null, { status: 503 })
  const p = new URL(req.url).searchParams
  const challenge = p.get('hub.challenge')
  const expected = Buffer.from(token)
  const provided = Buffer.from(p.get('hub.verify_token') ?? '')
  if (
    p.get('hub.mode') !== 'subscribe' ||
    !challenge ||
    provided.length !== expected.length ||
    !timingSafeEqual(provided, expected)
  ) return new Response(null, { status: 403 })
  return new Response(challenge, { headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(req: Request) {
  if (!configured() && !notificationRoute()) return new Response(null, { status: 503 })
  const limit = 3 * 1024 * 1024
  const reader = req.body?.getReader()
  if (!reader) return new Response(null, { status: 400 })
  let size = 0
  const chunks: Uint8Array[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > limit) {
      await reader.cancel()
      return new Response(null, { status: 413 })
    }
    chunks.push(value)
  }
  const bytes = Buffer.concat(chunks)
  if (!validSignature(bytes, req.headers.get('x-hub-signature-256')))
    return new Response(null, { status: 403 })
  try {
    if (await ingest(JSON.parse(bytes.toString()))) await notifyWorker()
    return new Response('OK')
  } catch (e) {
    return new Response(null, { status: e instanceof SyntaxError ? 400 : 503 })
  }
}
