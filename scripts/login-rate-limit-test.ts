// Run with LOGIN_TEST_DATABASE_URL pointing to a disposable, schema-initialized
// local PostgreSQL database and `node --import tsx scripts/login-rate-limit-test.ts`.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { NextRequest } from 'next/server'

async function run() {
  const url = new URL(process.env.LOGIN_TEST_DATABASE_URL || 'about:blank')
  assert(url.protocol === 'postgresql:' && ['127.0.0.1', 'localhost'].includes(url.hostname))
  assert(/^\/scan2ship_(booking|login)_[a-z0-9]+$/.test(url.pathname))
  for (const [key, value] of url.searchParams)
    assert(key === 'host' && /^\/private\/tmp\/(scan-login|wa-test)\.[a-zA-Z0-9]+$/.test(value))
  const secret = randomUUID()
  Object.assign(process.env, { DATABASE_URL: url.toString(), NODE_ENV: 'test', JWT_SECRET: secret, VERCEL: '1' })
  const { prisma } = await import('../src/lib/prisma')
  const { POST } = await import('../src/app/api/auth/login/route')
  const { loginSlots, finishLogin } = await import('../src/lib/login-rate-limiter')
  const office = '192.0.2.1'
  const id = randomUUID()
  const password = randomUUID()
  const hash = await bcrypt.hash(password, 4)
  const staff = Array.from({ length: 20 }, (_, i) => ({
    id: randomUUID(), name: 'Test', email: id + '-' + i + '@example.test', password: hash, updatedAt: new Date(),
  }))
  const email = staff[0].email
  const slots = loginSlots(email, secret)
  const login = (address: string, pass: string = password, ip = office) => POST(new NextRequest('http://localhost/api/auth/login', {
    method: 'POST',
    headers: {
      'x-vercel-forwarded-for': ip, 'x-real-ip': '198.51.100.1', 'x-forwarded-for': '198.51.100.2',
      authorization: 'Bearer ' + randomUUID(), cookie: 'auth-token=' + randomUUID(),
    },
    body: JSON.stringify({ email: address, password: pass }),
  }))
  const expire = (keys: string[]) => prisma.rate_limits.updateMany({
    where: { key: { in: keys } }, data: { expiresAt: new Date(0) },
  })
  const active = () => prisma.rate_limits.count({ where: { key: { in: slots }, expiresAt: { gt: new Date() } } })
  const blocked = async (response: Response, scope: 'account' | 'network' = 'account', maxSeconds = 900) => {
    assert.equal(response.status, 429)
    const wait = Number(response.headers.get('retry-after'))
    assert(wait > 0 && wait <= maxSeconds)
    const data = await response.json()
    assert.equal(data.retryAfter, wait)
    assert.equal(data.scope, scope)
  }
  try {
    assert.equal(await prisma.rate_limits.count({ where: { key: { startsWith: 'login:v2:' } } }), 0,
      'Run once per fresh test database')
    await prisma.clients.create({ data: {
      id, name: 'Office', companyName: 'Test', email: id + '@example.test', updatedAt: new Date(),
      users: { create: staff },
    } })
    await prisma.rate_limits.create({ data: {
      id: randomUUID(), key: 'auth:ip:' + office, count: 999, updatedAt: new Date(),
      windowStart: new Date(), expiresAt: new Date(Date.now() + 900000),
    } })
    const results = await Promise.all(staff.map(user => login(user.email)))
    for (const [index, result] of results.entries()) {
      assert.equal(result.status, 200)
      const body = await result.json()
      const claims = jwt.verify(body.session.token, secret, { algorithms: ['HS256'] }) as jwt.JwtPayload
      assert.equal(claims.clientId, id)
      assert.equal(claims.userId, staff[index].id)
      assert.equal(claims.exp! - claims.iat!, 28800)
      assert.equal(body.user.password, undefined)
    }
    for (const res of await Promise.all(Array.from({ length: 7 }, () => login(email)))) assert.equal(res.status, 200)
    assert.equal(await prisma.sessions.count({ where: { userId: staff[0].id, isActive: true, ipAddress: office } }), 1)
    assert.equal(await active(), 0)
    console.log('PASS shared office, JWT, repeated concurrent successes, single active session, legacy counters')

    for (let i = 0; i < 4; i++) assert.equal((await login(email, 'incorrect')).status, 401)
    assert.equal(await active(), 4)
    await assert.rejects(finishLogin(slots, async () => { throw Error('session write failed') }))
    assert.equal(await active(), 4)
    assert.equal((await login('  ' + email.toUpperCase() + '  ')).status, 200)
    assert.equal(await active(), 0)
    console.log('PASS rollback on session failure, reset on success')

    const attempts = await Promise.all(Array.from({ length: 14 }, (_, i) =>
      login(i % 2 ? email.toUpperCase() : ' ' + email + ' ', 'incorrect', '203.0.113.' + (i + 1))))
    assert.equal(attempts.filter(r => r.status === 401).length, 5)
    assert.equal(attempts.filter(r => r.status === 429).length, 9)
    assert.equal(await active(), 5)
    await blocked(await login(email))
    assert.equal((await login(staff[1].email)).status, 200)
    await expire([slots[0]])
    assert.equal((await login(email, 'incorrect')).status, 401)
    await blocked(await login(email))
    await expire(slots)
    assert.equal((await login(email)).status, 200)
    console.log('PASS rolling expiry, distributed concurrency, normalized keys, independent accounts')

    const unknown = id + '-missing@example.test'
    for (let i = 0; i < 5; i++) {
      const response = await login(unknown)
      assert.equal(response.status, 401)
      assert.deepEqual(await response.json(), { error: 'Invalid email or password' })
    }
    await blocked(await login(unknown.toUpperCase()))
    assert.equal(await prisma.rate_limits.count({ where: { key: { contains: '@' } } }), 0)
    console.log('PASS identical unknown-account protection and no plaintext emails')

    const ip = '192.0.2.99'
    const burst = () => Promise.all(Array.from({ length: 65 }, () => login('', '', ip)))
    const shortKey = 'login:v2:ip:60:' + ip
    const longKey = 'login:v2:ip:900:' + ip
    for (let i = 0; i < 2; i++) {
      const responses = await burst()
      assert.equal(responses.filter(r => r.status === 400).length, i ? 55 : 60)
      for (const r of responses.filter(r => r.status !== 400)) await blocked(r, 'network', i ? 900 : 60)
      await expire([shortKey])
    }
    await blocked(await login(email, password, ip), 'network')
    await expire([shortKey, longKey])
    assert.equal((await login(email, password, ip)).status, 200)
    console.log('PASS concurrent IP ceilings, user-supplied credentials ignored, automatic renewal')
  } finally {
    await prisma.$disconnect()
  }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
