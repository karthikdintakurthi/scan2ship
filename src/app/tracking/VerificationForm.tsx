'use client'

import { useEffect, useState } from 'react'
import { MessageCircle, ShieldCheck } from 'lucide-react'
import { trackingMobile } from '@/lib/tracking-mobile'

type Props = {
  mobile: string
  changeMobile: (value: string) => void
  onVerified: (seconds: number) => void
  onError: (message: string) => void
}

export default function VerificationForm({ mobile, changeMobile, onVerified, onError }: Props) {
  const [challenge, setChallenge] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState<'send' | 'verify' | null>(null)
  const [wait, setWait] = useState(0)
  const [validMinutes, setValidMinutes] = useState(0)

  useEffect(() => {
    if (wait <= 0) return
    const timeout = window.setTimeout(() => setWait(wait - 1), 1000)
    return () => window.clearTimeout(timeout)
  }, [wait])

  async function submit(action: 'send' | 'verify') {
    if (busy || (action === 'send' && wait > 0)) return
    const number = trackingMobile(mobile)
    if (!number) return onError('Enter a valid 10-digit mobile number.')
    if (action === 'verify' && !/^\d{6}$/.test(code))
      return onError('Enter the six-digit code from WhatsApp.')
    setBusy(action)
    onError('')
    try {
      const response = await fetch('/api/tracking/otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ mobile: number, action, ...(action === 'verify' && { challenge, code }) }),
      })
      const data = await response.json().catch(() => null)
      if (data?.retryAfter > 0) setWait(data.retryAfter)
      if (!response.ok) {
        onError(data?.error || 'Unable to verify your number. Please try again.')
        return
      }
      if (action === 'send' && data?.challenge) {
        setChallenge(data.challenge)
        setCode('')
        setValidMinutes(data.expiresIn / 60)
      } else if (action === 'verify' && data?.verified && data.expiresIn > 0) {
        onVerified(data.expiresIn)
      } else {
        onError('Unable to verify your number. Please try again.')
      }
    } catch {
      onError('Unable to connect. Please try again.')
    } finally {
      setBusy(null)
    }
  }

  const inputStyle =
    'w-full rounded-lg border border-gray-300 py-3 px-4 text-gray-900 bg-white focus:ring-2 focus:ring-blue-500'
  const actionStyle =
    'text-sm font-medium text-blue-700 hover:underline disabled:text-gray-500 disabled:no-underline'
  return (
    <form
      className="space-y-4 text-gray-900"
      onSubmit={(e) => {
        e.preventDefault()
        void submit(challenge ? 'verify' : 'send')
      }}
    >
      <div className="flex items-start gap-3 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-emerald-950">
        {challenge ? (
          <MessageCircle aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700" />
        ) : (
          <ShieldCheck aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700" />
        )}
        <div role="status" aria-atomic="true">
          <h3 className="font-semibold">
            {challenge ? 'OTP sent on WhatsApp' : 'WhatsApp OTP required for tracking'}
          </h3>
          <p className="mt-1 text-sm leading-5">
            {challenge ? (
              <>Check WhatsApp on <strong>+91 {trackingMobile(mobile)}</strong> for your six-digit code.
                Enter it below within {validMinutes} minutes. Never share your OTP.</>
            ) : (
              <>Enter the customer or reseller mobile number used for the order.
                We’ll send a six-digit one-time password (OTP) to that number on WhatsApp.</>
            )}
          </p>
        </div>
      </div>
      {!challenge ? (
        <>
          <div>
            <label htmlFor="mobile" className="block text-sm font-medium mb-2">
              Mobile Number
            </label>
            <input
              type="tel"
              id="mobile"
              autoComplete="tel"
              required
              value={mobile}
              disabled={!!busy}
              className={inputStyle}
              placeholder="Enter your 10-digit mobile number"
              onChange={(e) => {
                changeMobile(e.target.value)
                setWait(0)
              }}
            />
          </div>
          <p className="text-sm text-gray-600">
            By requesting a code, you agree to receive a verification message on WhatsApp.
          </p>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <label htmlFor="tracking-code" className="font-medium">
              WhatsApp verification code
            </label>
            <button
              type="button"
              className={actionStyle}
              disabled={!!busy}
              onClick={() => {
                setChallenge('')
                setCode('')
                setWait(0)
                changeMobile('')
              }}
            >
              Change number
            </button>
          </div>
          <div>
            <input
              key={challenge}
              autoFocus
              required
              id="tracking-code"
              type="text"
              autoComplete="one-time-code"
              inputMode="numeric"
              maxLength={6}
              value={code}
              placeholder="6-digit code"
              disabled={!!busy}
              className={inputStyle + ' tracking-widest'}
              onChange={(e) => {
                setCode(e.target.value.replace(/\D/g, ''))
                onError('')
              }}
            />
            <div className="flex flex-wrap justify-between gap-2 text-sm mt-2 text-gray-600">
              <span>Didn’t receive the OTP?</span>
              <button
                type="button"
                className={actionStyle}
                disabled={!!busy || wait > 0}
                onClick={() => void submit('send')}
              >
                {wait ? `Resend in ${wait}s` : 'Resend code'}
              </button>
            </div>
          </div>
        </>
      )}
      <button
        type="submit"
        disabled={!!busy || (!challenge && wait > 0)}
        className="w-full rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-medium py-3 px-4 disabled:opacity-60"
      >
        {busy === 'send'
          ? 'Sending OTP…'
          : busy === 'verify'
            ? 'Verifying…'
            : challenge
              ? 'Verify and track orders'
              : wait
                ? `Try again in ${wait}s`
                : 'Send OTP on WhatsApp'}
      </button>
    </form>
  )
}
