import { timingSafeEqual } from 'node:crypto'
import { configured, enabled } from './meta'

export async function runCron(request: Request, work: () => Promise<void>) {
  if (!enabled()) return new Response(null, { status: 204 })
  const key = process.env.CRON_SECRET
  const provided = Buffer.from(request.headers.get('authorization') || '')
  const expected = Buffer.from('Bearer ' + key)
  if (!key || key.length < 16 || provided.length !== expected.length || !timingSafeEqual(provided, expected))
    return new Response(null, { status: 401 })
  if (!configured()) return new Response(null, { status: 503 })
  await work()
  return new Response(null, { status: 204 })
}
