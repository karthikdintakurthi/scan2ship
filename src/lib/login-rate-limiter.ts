import { createHmac, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { Prisma } from '@prisma/client'
import { NextResponse } from 'next/server'
import { prisma } from './prisma'

const maxFailures = 5
const networkLimits = [
  { seconds: 60, limit: 60 },
  { seconds: 900, limit: 120 },
]
const saturatedCount = Math.max(...networkLimits.map(rule => rule.limit)) + 1

// Only trust the platform's single, overwritten address. A self-hosted deployment
// without a trusted proxy shares one fallback bucket instead of trusting user input.
export function loginAddress(request: Request) {
  const address = process.env.VERCEL === '1' ? request.headers.get('x-vercel-forwarded-for')?.trim() : ''
  if (!address || address.includes('%')) return 'unknown'
  if (isIP(address) === 4) return address
  if (isIP(address) !== 6) return 'unknown'
  const canonical = new URL('http://[' + address + ']').hostname.slice(1, -1)
  const mapped = canonical.match(/^::ffff:([a-f\d]+):([a-f\d]+)$/)
  if (!mapped) return canonical
  return mapped.slice(1).flatMap(hex => [parseInt(hex, 16) >> 8, parseInt(hex, 16) & 255]).join('.')
}

function loginBlocked(seconds: number, scope: 'account' | 'network') {
  const retryAfter = Math.max(1, seconds)
  return NextResponse.json(
    { error: 'Too many sign-in attempts. Please wait before trying again.', retryAfter, scope },
    { status: 429, headers: { 'Retry-After': String(retryAfter), 'Cache-Control': 'no-store' } },
  )
}

// All submissions (including malformed ones) count toward the broad network budgets.
// A single statement increments both windows. A blocked request never moves the deadline.
export async function checkLoginNetwork(request: Request) {
  const ip = loginAddress(request)
  const rows = networkLimits.map(({ seconds, limit }) => Prisma.sql`(
    ${randomUUID()}, ${'login:v2:ip:' + seconds + ':' + ip}, ${seconds}::int, ${limit}::int
  )`)
  const [result] = await prisma.$queryRaw<{ wait: number }[]>`
    WITH limits(id, key, duration, maximum) AS (VALUES ${Prisma.join(rows)}),
    clock AS (SELECT statement_timestamp() AT TIME ZONE 'UTC' AS ts),
    counters AS (
      INSERT INTO rate_limits (id, key, count, "windowStart", "expiresAt", "updatedAt")
      SELECT id, key, 1, ts, ts + duration * interval '1 second', ts
      FROM limits CROSS JOIN clock ORDER BY key
      ON CONFLICT (key) DO UPDATE SET
        count = CASE WHEN rate_limits."expiresAt" <= EXCLUDED."windowStart" THEN 1
                     ELSE LEAST(rate_limits.count + 1, ${saturatedCount}::int) END,
        "windowStart" = CASE WHEN rate_limits."expiresAt" <= EXCLUDED."windowStart"
                             THEN EXCLUDED."windowStart" ELSE rate_limits."windowStart" END,
        "expiresAt" = CASE WHEN rate_limits."expiresAt" <= EXCLUDED."windowStart"
                           THEN EXCLUDED."expiresAt" ELSE rate_limits."expiresAt" END,
        "updatedAt" = EXCLUDED."updatedAt"
      RETURNING key, count, "expiresAt"
    )
    SELECT COALESCE(MAX(CEIL(EXTRACT(epoch FROM ("expiresAt" - ts)))), 0)::int AS wait
    FROM counters JOIN limits USING (key) CROSS JOIN clock WHERE count > maximum
  `
  return result.wait > 0 ? loginBlocked(result.wait, 'network') : null
}

// Five independently expiring slots implement a rolling window, including across
// Vercel instances. Keys are bounded, indexed and independent of legacy auth:* rows.
export function loginSlots(normalizedEmail: string, secret: string) {
  const digest = createHmac('sha256', secret).update('login:v2:account:' + normalizedEmail).digest('hex')
  return Array.from({ length: maxFailures }, (_, i) => 'login:v2:account:' + digest + ':' + i)
}

async function failures(db: Prisma.TransactionClient, slots: string[]) {
  return db.$queryRaw<{ key: string; seconds: number }[]>`
    SELECT key, CEIL(EXTRACT(epoch FROM ("expiresAt" - ts)))::int AS seconds
    FROM rate_limits CROSS JOIN (SELECT statement_timestamp() AT TIME ZONE 'UTC' AS ts) clock
    WHERE key IN (${Prisma.join(slots)}) AND "expiresAt" > ts
    ORDER BY "expiresAt"
  `
}

// Reject known lockouts before the user query or expensive password comparison.
export async function checkLoginAccount(slots: string[]) {
  const active = await failures(prisma, slots)
  return active.length === maxFailures ? loginBlocked(active[0].seconds, 'account') : null
}

// Recheck after bcrypt, serializing the final decision per account. No connection
// is held during bcrypt. Even simultaneous correct passwords must pass this gate.
// The transaction-scoped lock is released on commit or rollback with pooled connections.
export async function finishLogin(
  slots: string[],
  issueSession: ((tx: Prisma.TransactionClient) => Promise<NextResponse>) | null,
) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${slots[0]}, 0))`
    const active = await failures(tx, slots)
    if (active.length === maxFailures) return loginBlocked(active[0].seconds, 'account')
    if (issueSession) {
      if (active.length) await tx.rate_limits.deleteMany({ where: { key: { in: slots } } })
      return issueSession(tx)
    }

    const key = slots.find(slot => !active.some(row => row.key === slot))!
    await tx.$executeRaw`
      INSERT INTO rate_limits (id, key, count, "windowStart", "expiresAt", "updatedAt")
      SELECT ${randomUUID()}, ${key}, 1, ts, ts + interval '15 minutes', ts
      FROM (SELECT statement_timestamp() AT TIME ZONE 'UTC' AS ts) clock
      ON CONFLICT (key) DO UPDATE SET count = 1, "windowStart" = EXCLUDED."windowStart",
        "expiresAt" = EXCLUDED."expiresAt", "updatedAt" = EXCLUDED."updatedAt"
    `
    return NextResponse.json(
      { error: 'Invalid email or password' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } },
    )
  }, { isolationLevel: 'ReadCommitted' })
}
