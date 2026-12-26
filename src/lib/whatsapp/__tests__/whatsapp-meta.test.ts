import { send, sendReaction } from '../meta'

jest.mock('@/lib/prisma', () => ({ prisma: {} }))

const request = jest.mocked(global.fetch)
const destination = { to: '919999999999' }
const body = { text: 'private address' }

beforeEach(() => {
  request.mockReset()
})

function response(status: number, data: unknown) {
  return { status, ok: status === 200, json: async () => data } as Response
}

test('logs only safe diagnostics for a rejected plain text reply', async () => {
  const secret = 'access token secret ' + destination.to + body.text
  request.mockResolvedValueOnce(
    response(400, {
      error: {
        code: 190,
        error_subcode: 463,
        message: secret,
        is_transient: false,
        error_data: { details: secret },
      },
    }),
  )
  await expect(send(destination, body)).rejects.toThrow('WhatsApp delivery failed')
  expect(console.warn).toHaveBeenCalledWith('WhatsApp Graph API rejected message', {
    kind: 'text',
    quoted: false,
    status: 400,
    code: 190,
    subcode: 463,
    reason: 'access token',
    transient: false,
  })
  expect(request).toHaveBeenCalledTimes(1)
})

test('does not log reflected text or malformed codes for reactions', async () => {
  request.mockResolvedValueOnce(
    response(403, {
      error: {
        code: body.text,
        error_subcode: Number(destination.to),
        message: body.text,
        is_transient: body.text,
      },
    }),
  )
  await expect(sendReaction(destination, 'private-id', '✅')).rejects.toThrow('WhatsApp delivery failed')
  expect(console.warn).toHaveBeenCalledWith('WhatsApp Graph API rejected message', {
    kind: 'reaction',
    quoted: false,
    status: 403,
    code: null,
    subcode: null,
    reason: 'unknown',
    transient: null,
  })
})

test.each([100, 131009])('logs quote rejection %i and retries once without the quote', async (code) => {
  request
    .mockResolvedValueOnce(response(400, { error: { code } }))
    .mockResolvedValueOnce(response(200, { messages: [{ id: 'receipt' }] }))
  await expect(send(destination, body, 'original')).resolves.toBe('receipt')
  expect(console.warn).toHaveBeenCalledTimes(1)
  expect(console.warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ quoted: true, code }),
  )
  expect(request).toHaveBeenCalledTimes(2)
  expect(JSON.parse(String(request.mock.calls[1][1]?.body))).not.toHaveProperty('context')
})

test('handles a non-JSON failure without sending twice', async () => {
  request.mockResolvedValueOnce({
    status: 502,
    ok: false,
    json: async () => {
      throw Error('private')
    },
  } as unknown as Response)
  await expect(send(destination, body, 'original')).rejects.toThrow('WhatsApp delivery failed')
  expect(console.warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ status: 502, code: null }),
  )
  expect(request).toHaveBeenCalledTimes(1)
})
