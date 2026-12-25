import { setTimeout as sleep } from 'node:timers/promises'
import { configured } from '../src/lib/whatsapp/meta'
import { maintenance, tick } from '../src/lib/whatsapp/worker'

async function main() {
  if (process.env.VERCEL === '1') throw Error('Vercel deployments use the queue consumer and cron routes')
  if (!configured()) throw Error('Configure WhatsApp before starting its worker')
  let last = 0
  for (;;) {
    try {
      if (Date.now() - last > 3600000) {
        await maintenance()
        last = Date.now()
      }
      if (!(await tick())) await sleep(1000)
    } catch {
      console.error('WhatsApp queue unavailable')
      await sleep(5000)
    }
  }
}
void main()
