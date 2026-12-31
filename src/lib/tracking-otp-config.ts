export const trackingOtpEnabled = () => process.env.TRACKING_OTP_ENABLED === 'true'
export const trackingCookie = 's2s-tracking'
export const sessionSeconds = 600
// Only the server chooses the grant lifetime. Never accept a duration from the browser.
export function trackingRememberDays() {
  const days = Number(process.env.TRACKING_OTP_REMEMBER_DAYS ?? 30)
  return Number.isInteger(days) && days > 0 && days <= 30 ? days : 0
}
export const codeSeconds = 300
export const cooldown = 60
export const maxAttempts = 5
