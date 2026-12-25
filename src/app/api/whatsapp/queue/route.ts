import { handleCallback } from '@vercel/queue'
import { configured } from '@/lib/whatsapp/meta'
import { topic } from '@/lib/whatsapp/queue'
import { processBatch } from '@/lib/whatsapp/worker'

// Vercel makes the queue/v2beta trigger private. A delivery can only wake
// existing database work, never supply a destination, order or client.
const consume = handleCallback<{ version: number }>(async (signal, metadata) => {
  if (metadata.topicName !== topic || signal?.version !== 1) return
  await processBatch()
})

export async function POST(request: Request) {
  if (process.env.VERCEL !== '1' || !configured()) return new Response(null, { status: 204 })
  return consume(request)
}
