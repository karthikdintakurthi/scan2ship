/** @jest-environment node */
import { createHash } from 'node:crypto'
import { ReadableStream } from 'node:stream/web'
import { downloadOrderImage, InvalidImage } from '../media'

const image = { id: '1234567', mime: 'image/jpeg' }
const jpeg = Buffer.from('ffd8ffe000104a4649460001ffd9', 'hex')
const url = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1234567'
const sha256 = createHash('sha256').update(jpeg).digest()
const mock = jest.mocked(fetch)
const original = process.env

beforeEach(() => {
  mock.mockReset()
  process.env = { ...original, WA_PHONE_ID: '55555', WA_TOKEN: 'test-order-token', WA_VERSION: 'v25.0' }
})
afterEach(() => { process.env = original })

function lookup(extra: object = {}) {
  mock.mockResolvedValueOnce({
    ok: true,
    json: async () => ({ id: image.id, mime_type: image.mime, url, sha256: sha256.toString('hex'), ...extra }),
  } as Response)
}
function download(chunks: Buffer[], contentType = image.mime, length = '') {
  mock.mockResolvedValueOnce({
    ok: true,
    headers: new Headers({ 'content-type': contentType, 'content-length': length }),
    body: new ReadableStream({
      start(controller) {
        chunks.forEach(chunk => controller.enqueue(chunk))
        controller.close()
      },
    }),
  } as unknown as Response)
}

it('uses the order phone and token, checks the webhook and metadata digests, and handles streamed JPEGs', async () => {
  lookup()
  download([jpeg.subarray(0, 2), jpeg.subarray(2)], 'application/octet-stream')
  const data = await downloadOrderImage({ ...image, sha256: sha256.toString('base64') })
  expect(data).toBe('data:image/jpeg;base64,' + jpeg.toString('base64'))
  const options = expect.objectContaining({
    headers: { Authorization: 'Bearer test-order-token' }, redirect: 'error', cache: 'no-store',
  })
  expect(mock).toHaveBeenNthCalledWith(1, 'https://graph.facebook.com/v25.0/1234567?phone_number_id=55555', options)
  expect(mock).toHaveBeenNthCalledWith(2, url, options)
})

it.each([{ mime: 'application/pdf' }, { mime: 'image/svg+xml' }, { id: '../messages' }, { id: '' }])(
  'rejects invalid message media before any network access %j', async extra => {
    await expect(downloadOrderImage({ ...image, ...extra })).rejects.toThrow(InvalidImage)
    expect(mock).not.toHaveBeenCalled()
  },
)

it.each([
  { url: 'http://lookaside.fbsbx.com/file' },
  { url: 'https://lookaside.fbsbx.com.example.org/file' },
  { url: 'https://other@lookaside.fbsbx.com/file' },
  { url: 'https://lookaside.fbsbx.com:444/file' },
  { url: 'invalid' },
  { file_size: 5 * 1024 * 1024 + 1 },
  { id: '7654321' },
  { mime_type: 'image/png' },
])('refuses unsafe or mismatched media metadata %j', async extra => {
  lookup(extra)
  await expect(downloadOrderImage(image)).rejects.toThrow(InvalidImage)
  expect(mock).toHaveBeenCalledTimes(1)
})

it('rejects oversize headers, streamed overflow, wrong format, signature and digest', async () => {
  for (const response of [
    () => download([jpeg], image.mime, '99999999'),
    () => download([Buffer.alloc(5 * 1024 * 1024), Buffer.alloc(1)]),
    () => download([jpeg], 'text/html'),
    () => download([Buffer.from('not a jpeg')]),
    () => download([jpeg, Buffer.from('extra bytes')]),
  ]) {
    lookup()
    response()
    await expect(downloadOrderImage(image)).rejects.toThrow(InvalidImage)
  }
  lookup()
  download([jpeg])
  await expect(downloadOrderImage({ ...image, sha256: 'incorrect' })).rejects.toThrow(InvalidImage)
})

it('resolves a new URL on retry, without surfacing upstream error details', async () => {
  lookup()
  mock.mockResolvedValueOnce({ ok: false, status: 404, text: async () => 'private' } as Response)
  await expect(downloadOrderImage(image)).rejects.toThrow('Image download failed')
  lookup({ url: url + '&new=1' })
  download([jpeg])
  expect(await downloadOrderImage(image)).toContain('data:image/jpeg;')
  expect(mock.mock.calls[3][0]).toBe(url + '&new=1')
})
