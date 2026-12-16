import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

type Credentials = { apiKey: string; trackingToken: string }
type Scope = { clientId: string; pickup: string; production: boolean }

function key() {
  const secret = process.env.ENCRYPTION_KEY
  if (!secret || secret.length < 32) throw new Error('DTDC encryption key unavailable')
  return createHash('sha256').update('scan2ship:dtdc:v1:').update(secret).digest()
}

function context({ clientId, pickup, production }: Scope) {
  return Buffer.from(JSON.stringify([clientId, pickup, production]))
}

export function sealCredentials(scope: Scope, credentials: Credentials) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(), iv)
  cipher.setAAD(context(scope))
  const data = Buffer.concat([cipher.update(JSON.stringify(credentials)), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
}

// Accounts saved before direct tokens still have a usable booking key.
export function readCredentials(account: Scope & { credentials: string }): { apiKey: string; trackingToken?: string } {
  const data = Buffer.from(account.credentials, 'base64')
  const cipher = createDecipheriv('aes-256-gcm', key(), data.subarray(0, 12))
  cipher.setAAD(context(account))
  cipher.setAuthTag(data.subarray(12, 28))
  const { apiKey, trackingToken } = JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString())
  return { apiKey, trackingToken }
}
