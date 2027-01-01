import { NextRequest, NextResponse } from 'next/server'
import { applySecurityMiddleware } from '@/lib/security-middleware'
import { trackingMobile } from '@/lib/tracking-mobile'
import { resolveTrackingClient } from '@/lib/tracking-client'
import { trackingOtpEnabled } from '@/lib/tracking-otp-config'
import { forgetTrackingMobile, remainingTrackingSeconds, requestTrackingCode, SendLimit, trackingCookieName, verifyTrackingCode } from '@/lib/tracking-otp'

const json = (body: object, status = 200) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })

export async function POST(request: NextRequest) {
  if (!trackingOtpEnabled()) return json({ error: 'Verification is disabled.' }, 404)
  try {
    const site = request.headers.get('sec-fetch-site')
    if (
      (site && site !== 'same-origin') ||
      request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
    )
      return json({ error: 'Invalid verification request.' }, 403)
    const blocked = await applySecurityMiddleware(request, new NextResponse(), { rateLimit: 'api' })
    if (blocked) return blocked
    const body = await request.json().catch(() => null)
    const mobile = trackingMobile(body?.mobile)
    if (!mobile) return json({ error: 'Enter a valid 10-digit mobile number.' }, 400)
    const client = await resolveTrackingClient(body.trackingCode)
    if (client === null) return json({ error: 'Tracking link unavailable.' }, 404)
    if (body.action === 'forget') {
      await forgetTrackingMobile(request, mobile, client)
      const response = json({ verified: false })
      response.cookies.set(trackingCookieName(client), '', {
        path: '/api/tracking',
        maxAge: 0,
        httpOnly: true,
        sameSite: 'strict',
        secure: process.env.NODE_ENV === 'production',
      })
      return response
    }
    if (body.action === 'send') {
      // A valid grant skips both the paid send and its counters. Never renew it on use.
      const expiresIn = await remainingTrackingSeconds(request, mobile, client)
      if (expiresIn > 0) return json({ verified: true, expiresIn })
      const ip =
        request.headers.get('x-vercel-forwarded-for')?.split(',')[0].trim() ||
        request.headers.get('x-real-ip') ||
        request.headers.get('x-forwarded-for')?.split(',')[0].trim() ||
        'unknown'
      return json(await requestTrackingCode(mobile, ip, client))
    }
    if (
      body.action !== 'verify' ||
      typeof body.challenge !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(body.challenge) ||
      typeof body.code !== 'string' ||
      !/^\d{6}$/.test(body.code)
    )
      return json({ error: 'Enter the six-digit code from WhatsApp.' }, 400)
    const session = await verifyTrackingCode(mobile, body.challenge, body.code, body.remember === true, client)
    if (!session) return json({ error: 'Invalid or expired code. Try again or request a new code.' }, 400)
    const response = json({ verified: true, expiresIn: session.expiresIn })
    response.cookies.set(trackingCookieName(client), session.token, {
      path: '/api/tracking',
      httpOnly: true,
      sameSite: 'strict',
      secure: process.env.NODE_ENV === 'production',
      maxAge: session.expiresIn,
    })
    return response
  } catch (error) {
    if (error instanceof SendLimit) {
      const response = json(
        { error: 'Please wait before requesting another code.', retryAfter: error.seconds },
        429,
      )
      response.headers.set('Retry-After', String(error.seconds))
      return response
    }
    return json({ error: 'WhatsApp verification is temporarily unavailable. Please try again later.' }, 503)
  }
}
