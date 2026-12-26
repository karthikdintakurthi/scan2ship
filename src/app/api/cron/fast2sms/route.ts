import { timingSafeEqual } from 'node:crypto'
import { processTrackingNotifications } from '@/lib/fast2sms/worker'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET
  const provided = Buffer.from(request.headers.get('authorization') || '')
  const expected = Buffer.from('Bearer ' + secret)
  if (
    !secret ||
    secret.length < 16 ||
    provided.length !== expected.length ||
    !timingSafeEqual(provided, expected)
  )
    return new Response(null, { status: 401 })
  if (process.env.VERCEL_ENV !== 'production') return new Response(null, { status: 204 })
  try {
    await processTrackingNotifications()
    return new Response(null, { status: 204 })
  } catch {
    return new Response(null, { status: 503 })
  }
}
