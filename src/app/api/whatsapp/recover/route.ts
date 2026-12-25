import { runCron } from '@/lib/whatsapp/cron'
import { processBatch } from '@/lib/whatsapp/worker'

export const dynamic = 'force-dynamic'

export function GET(request: Request) {
  return runCron(request, processBatch)
}
