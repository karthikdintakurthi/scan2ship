import { createHash } from 'node:crypto'

const limit = 5 * 1024 * 1024
const mediaHosts = new Set(['lookaside.fbsbx.com', 'lookaside.facebook.com'])
export type OrderImage = { id: string; mime: string; sha256?: string }
export class InvalidImage extends Error {}

function mime(value?: string | null) {
  return value?.split(';')[0].trim().toLowerCase().replace(/^image\/jpg$/, 'image/jpeg')
}

export function supportedImage(image: OrderImage) {
  const type = mime(image.mime)
  return /^\d{1,32}$/.test(image.id) && (type === 'image/jpeg' || type === 'image/png')
}

async function readImage(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) throw new InvalidImage()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.length
    if (size > limit) {
      await reader.cancel()
      throw new InvalidImage()
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks, size)
}

// Resolve a fresh URL for every worker attempt. Never use a URL from the sender,
// forward authorization on a redirect, or persist either the URL or the bytes.
export async function downloadOrderImage(image: OrderImage) {
  if (!supportedImage(image)) throw new InvalidImage()
  const type = mime(image.mime)
  const params = new URLSearchParams({ phone_number_id: process.env.WA_PHONE_ID! })
  const options: RequestInit = {
    headers: { Authorization: 'Bearer ' + process.env.WA_TOKEN! },
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  }
  const metadata = await fetch(`https://graph.facebook.com/${process.env.WA_VERSION}/${image.id}?${params}`, options)
  if (!metadata.ok) throw Error('Image lookup failed')
  const meta = await metadata.json()
  if (String(meta.id) !== image.id || mime(meta.mime_type) !== type || Number(meta.file_size) > limit)
    throw new InvalidImage()
  if (typeof meta.url !== 'string' || !URL.canParse(meta.url)) throw new InvalidImage()
  const url = new URL(meta.url)
  if (url.protocol !== 'https:' || !mediaHosts.has(url.hostname) || url.port || url.username || url.password)
    throw new InvalidImage()
  const response = await fetch(url.href, options)
  if (!response.ok) throw Error('Image download failed')
  const contentType = mime(response.headers.get('content-type'))
  if ((contentType && contentType !== type && contentType !== 'application/octet-stream') ||
      Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw new InvalidImage()
  }
  const bytes = await readImage(response)
  const signature = Buffer.from(type === 'image/png' ? '89504e470d0a1a0a' : 'ffd8ff', 'hex')
  if (!bytes.subarray(0, signature.length).equals(signature)) throw new InvalidImage()
  const digest = createHash('sha256').update(bytes).digest()
  for (const expected of [image.sha256, meta.sha256]) {
    if (expected && expected !== digest.toString('base64') && expected !== digest.toString('hex'))
      throw new InvalidImage()
  }
  return `data:${type};base64,${bytes.toString('base64')}`
}
