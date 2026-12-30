import { sendMetaTemplate, templateConfig } from './customer-templates'

const original = process.env
const payload = { kind: 'otp', mobile: '9000000001', code: '123456' } as const
const http = jest.mocked(fetch)
function respond(status: number, body: object) {
  http.mockResolvedValueOnce({ status, ok: status === 200, json: async () => body } as Response)
}

beforeEach(() => {
  process.env = {
    ...original,
    WA_PHONE_ID: '222222',
    WA_NOTIFICATION_PHONE_ID: '111111',
    WA_NOTIFICATION_WABA_ID: '333333',
    WA_NOTIFICATION_TOKEN: '',
    WA_VERSION: 'v25.0',
    WA_TOKEN: 'test-key',
    WA_SECRET: 'test-secret',
    WA_VERIFY: 'verify',
    WA_OTP_TEMPLATE: 'customer_otp',
    WA_OTP_LANGUAGE: '',
    WA_SHIPMENT_TEMPLATE: '',
  }
  jest.clearAllMocks()
  if (!AbortSignal.timeout)
    Object.defineProperty(AbortSignal, 'timeout', { value: () => new AbortController().signal })
})
afterEach(() => {
  process.env = original
  jest.restoreAllMocks()
})

test('can share the app token and use just one approved template', async () => {
  expect(templateConfig('shipment')).toBeNull()
  expect(templateConfig('otp')).toMatchObject({ token: 'test-key', language: 'en' })
  respond(200, { messages: [{ id: 'wamid.testid' }] })
  expect(await sendMetaTemplate(payload)).toEqual({
    state: 'accepted',
    requestId: expect.stringMatching(/^meta:[a-f0-9]{64}$/),
  })
  expect(http).toHaveBeenCalledTimes(1)
})

test.each([
  ['WA_NOTIFICATION_PHONE_ID', '222222'],
  ['WA_NOTIFICATION_WABA_ID', ''],
  ['WA_TOKEN', ''],
  ['WA_SECRET', ''],
  ['WA_VERIFY', ''],
  ['WA_VERSION', '../'],
  ['WA_OTP_TEMPLATE', ''],
  ['WA_SHIPMENT_TEMPLATE', 'customer_otp'],
  ['WA_OTP_LANGUAGE', 'bad-code'],
])('fails closed for invalid %s', async (key, value) => {
  process.env[key] = value
  expect((await sendMetaTemplate(payload)).reason).toBe('meta_configuration')
  expect(http).not.toHaveBeenCalled()
})

test('refuses malformed destinations, codes and shipment fields', async () => {
  await sendMetaTemplate({ ...payload, code: '12345' })
  await sendMetaTemplate({ ...payload, mobile: '1234567890' })
  process.env.WA_SHIPMENT_TEMPLATE = 'tracking_alert'
  await sendMetaTemplate({ kind: 'shipment', mobile: payload.mobile, fields: ['incomplete'] })
  expect(http).not.toHaveBeenCalled()
})

test.each([
  [200, 'unknown'],
  [400, 'rejected'],
  [408, 'unknown'],
  [429, 'queued'],
  [503, 'unknown'],
] as const)('classifies HTTP %i without exposing provider details', async (status, state) => {
  respond(status, { error: { code: 131026, message: payload.mobile + payload.code } })
  expect(await sendMetaTemplate(payload)).toEqual({ state, reason: 'meta_131026' })
  expect(http).toHaveBeenCalledTimes(1)
  expect(console.warn).toHaveBeenCalledWith('WhatsApp template not accepted', {
    kind: 'otp',
    status,
    reason: 'meta_131026',
  })
})

test('does not retry a malformed success response or network failure', async () => {
  respond(200, { messages: [{ id: 'unrecognized' }] })
  expect((await sendMetaTemplate(payload)).state).toBe('unknown')
  http.mockRejectedValueOnce(new Error('private'))
  expect(await sendMetaTemplate(payload)).toEqual({ state: 'unknown', reason: 'network' })
  expect(http).toHaveBeenCalledTimes(2)
  expect(JSON.stringify(jest.mocked(console.warn).mock.calls)).not.toContain('private')
})
