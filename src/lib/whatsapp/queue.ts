import { send } from '@vercel/queue'
import { configured } from './meta'

export const topic = 'scan2ship-whatsapp'

// Publish only after commit. The queue carries no customer data or job IDs.
// Recovery cron can drain PostgreSQL directly if publishing fails.
export async function notifyWorker(delaySeconds = 0) {
  if (process.env.VERCEL !== '1' || !configured()) return
  try {
    await send(topic, { version: 1 }, { delaySeconds, retentionSeconds: 300 })
  } catch {
    console.warn('WhatsApp queue notification failed. Pending work will be recovered by cron.')
  }
}
