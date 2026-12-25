import type { dtdc_accounts, Prisma } from '@prisma/client'
import { bookingPayload, sendBooking } from '@/lib/dtdc/booking'
import { readCredentials, sealCredentials } from '@/lib/dtdc/credentials'
import { normalizeTracking, trackDtdc } from '@/lib/dtdc/tracking'

jest.mock('@/lib/prisma', () => ({ prisma: {} }))

const account: dtdc_accounts = {
  id: 'a', clientId: 'merchant', pickup: 'warehouse', production: false, enabled: true,
  serviceType: 'B2C PREMIUM', customerCode: 'ACCT', riskSurcharge: false, commodity: 'Books',
  senderName: 'Store', phone: '9000000000', address: 'Warehouse', city: 'Delhi',
  state: 'Delhi', pincode: '110001', credentials: ''
}
const order: Prisma.ordersUncheckedCreateInput = {
  clientId: account.clientId, name: 'Test', mobile: '+91 9000000001', address: 'Main road',
  city: 'Salem', state: 'Tamil Nadu', pincode: '636010', country: 'India', package_value: 500,
  weight: 250, total_items: 3, shipment_length: 12, shipment_breadth: 10, shipment_height: 6,
  courier_service: 'dtdc_api', pickup_location: account.pickup, updated_at: new Date()
}

describe('DTDC booking', () => {
  it('binds encrypted credentials to client, pickup and environment', () => {
    const secrets = { apiKey: 'key-abc', trackingToken: 'token-abc' }
    const credentials = sealCredentials(account, secrets)
    expect(credentials).not.toContain(secrets.apiKey)
    expect(credentials).not.toContain(secrets.trackingToken)
    expect(readCredentials({ ...account, credentials })).toEqual(secrets)
    for (const change of [{ clientId: 'other' }, { pickup: 'other' }, { production: true }]) {
      expect(() => readCredentials({ ...account, credentials, ...change })).toThrow()
    }
  })

  it('uses Delhivery’s 10 cm defaults when the order form omits dimensions', () => {
    const formOrder = { ...order, shipment_length: undefined, shipment_breadth: undefined, shipment_height: undefined }
    expect(bookingPayload(account, formOrder, 'ref').consignments[0]).toMatchObject({
      dimension_unit: 'CM', length: '10', width: '10', height: '10'
    })
  })

  it('defaults only missing dimensions and preserves explicit API values', () => {
    const partial = { ...order, shipment_length: null, shipment_breadth: 7.5 }
    expect(bookingPayload(account, partial, 'ref').consignments[0]).toMatchObject({
      length: '10', width: '7.5', height: '6'
    })
  })

  it('converts grams once, maps breadth and keeps parcel count separate from item count', () => {
    const [item] = bookingPayload(account, order, 'ref').consignments
    expect(item).toMatchObject({
      customer_code: 'ACCT', service_type_id: 'B2C PREMIUM', customer_reference_number: 'ref',
      weight: '0.25', weight_unit: 'KG', dimension_unit: 'CM', width: '10', num_pieces: '1',
      destination_details: { phone: '9000000001' }, cod_amount: '', cod_collection_mode: ''
    })
    expect(bookingPayload(account, { ...order, is_cod: true, cod_amount: 175 }, 'ref').consignments[0])
      .toMatchObject({ cod_collection_mode: 'CASH', cod_amount: '175', declared_value: '500' })
  })

  it('blocks invalid parcels and COD amounts before booking', () => {
    for (const invalid of [{ is_cod: true }, { shipment_height: 0 }, { weight: -2 }, { pincode: 'NA' }]) {
      expect(() => bookingPayload(account, { ...order, ...invalid }, 'ref')).toThrow()
    }
  })

  it.each([
    { reason: 'Destination pincode not serviceable' },
    { message: 'Destination pincode not serviceable' },
    { error_message: 'Destination pincode not serviceable' },
    { error: { message: 'Destination pincode not serviceable' } },
    { errors: [{ reason: 'Destination pincode not serviceable' }] }
  ])('shows the consignment rejection before any envelope message for %j', async failure => {
    const request = jest.mocked(fetch).mockClear()
    request.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({
      status: 'OK', message: 'Processed', data: [{ success: false, customer_reference_number: 'ref', ...failure }]
    }) } as Response)
    await expect(sendBooking(account, bookingPayload(account, order, 'ref'), 'booking-key')).rejects.toMatchObject({
      status: 422, message: 'DTDC declined the shipment. Destination pincode not serviceable'
    })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('keeps the reason from a request-level validation error and redacts echoed fields', async () => {
    jest.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({
      errorMessage: 'Invalid service for ACCT.\nMain road 9000000001 booking-key', debug: 'private'
    }) } as Response)
    await expect(sendBooking(account, bookingPayload(account, order, 'ref'), 'booking-key')).rejects.toMatchObject({
      status: 422, message: 'DTDC declined the shipment. Invalid service for [redacted]. [redacted] [redacted] [redacted]'
    })
  })

  it('returns the request reference for unsafe or missing reasons, including a non-JSON 400', async () => {
    const request = jest.mocked(fetch)
    request.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({
      status: 'OK', data: [{ success: false, reason: 'Authorization: Bearer secret' }]
    }) } as Response)
    request.mockResolvedValueOnce(new Response('invalid JSON', { status: 400 }))
    for (let i = 0; i < 2; i++) {
      await expect(sendBooking(account, bookingPayload(account, order, 'S2S123'), 'booking-key')).rejects.toMatchObject({
        status: 422, message: 'DTDC declined the shipment without a usable reason. Contact DTDC with reference S2S123.'
      })
    }
  })

  it('keeps mismatched rejections and server failures unconfirmed', async () => {
    for (const status of [200, 503]) {
      jest.mocked(fetch).mockResolvedValueOnce({ ok: status === 200, status, json: async () => ({
        data: [{ success: false, customer_reference_number: 'other', reason: 'Other order failed' }]
      }) } as Response)
      await expect(sendBooking(account, bookingPayload(account, order, 'ref'), 'booking-key')).rejects.toThrow(
        status === 200 ? 'Unconfirmed AWB' : 'Unknown booking outcome'
      )
    }
  })

  it('accepts only a successful matching parent AWB, even for HTTP 200', async () => {
    const payload = bookingPayload(account, order, 'ref')
    const item = { success: true, customer_reference_number: 'ref', reference_number: 'ABC', pieces: [{ reference_number: 'ABC001' }] }
    const respond = (data: unknown[]) => {
      jest.mocked(fetch).mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ status: 'OK', data }) } as Response)
      return sendBooking(account, payload, 'test')
    }
    await expect(respond([item])).resolves.toBe('ABC')
    await expect(respond([{ ...item, success: false }])).rejects.toThrow('Conflicting DTDC response')
    await expect(respond([{ ...item, customer_reference_number: 'other' }])).rejects.toThrow()
    await expect(respond([{ ...item, reference_number: '' }])).rejects.toThrow()
    await expect(respond([])).rejects.toThrow()
  })
})

describe('DTDC tracking', () => {
  const result = {
    statusFlag: true, status: 'SUCCESS',
    trackHeader: { strShipmentNo: 'ABC', strStatus: 'Delivered', strStatusTransOn: '01022026', strStatusTransTime: '1009' },
    trackDetails: [
      { strCode: 'PCUP', strAction: 'Picked Up', strActionDate: '31012026', strActionTime: '0910' },
      { strCode: 'NONDLV', strAction: 'Not Delivered', sTrRemarks: 'Closed', strActionDate: '31012026', strActionTime: '1100' },
      { strCode: 'DLV', strAction: 'Delivered', strActionDate: '01022026', strActionTime: '1009', strNDCOTP: 'sensitive' }
    ]
  }
  it.each([false, true])('uses the issued token in a single tracking request (production=%s)', async production => {
    const scoped = { ...account, production }
    const credentials = sealCredentials(scoped, { apiKey: 'booking-key', trackingToken: 'issued.token+value=' })
    const request = jest.mocked(fetch).mockClear()
    request.mockResolvedValueOnce({ ok: true, status: 200, json: async () => result } as Response)
    const data = await trackDtdc({ ...scoped, credentials }, 'ABC')
    expect(data.current_status).toBe('Delivered')
    expect(request).toHaveBeenCalledTimes(1)
    const host = production ? 'https://blktracksvc.dtdc.com' : 'https://dtdcstagingapi.dtdc.com/dtdc-tracking-api'
    expect(request).toHaveBeenCalledWith(host + '/dtdc-api/rest/JSONCnTrk/getTrackDetails', expect.objectContaining({
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-access-token': 'issued.token+value=' },
      body: JSON.stringify({ trkType: 'cnno', strcnno: 'ABC', addtnlDtl: 'Y' })
    }))
    expect(JSON.stringify(data)).not.toContain('issued.token')
  })

  it('requires a direct token for legacy accounts and preserves their booking key', async () => {
    const legacy = { apiKey: 'old-key', username: 'old-user', password: 'old-password' }
    const credentials = sealCredentials(account, { ...legacy, trackingToken: '' })
    const request = jest.mocked(fetch).mockClear()
    expect(readCredentials({ ...account, credentials }).apiKey).toBe('old-key')
    await expect(trackDtdc({ ...account, credentials }, 'ABC')).rejects.toThrow('add the DTDC tracking token')
    expect(request).not.toHaveBeenCalled()
  })

  it('reports a rejected token without retrying or revealing the secret', async () => {
    const credentials = sealCredentials(account, { apiKey: 'booking-key', trackingToken: 'expired-token' })
    const request = jest.mocked(fetch).mockClear()
    request.mockResolvedValueOnce({ ok: false, status: 401 } as Response)
    await expect(trackDtdc({ ...account, credentials }, 'ABC')).rejects.toThrow(
      'DTDC rejected the tracking token. Ask a super admin to update it.'
    )
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('returns only the modal fields with the latest scan first', () => {
    const data = normalizeTracking(result, 'ABC')
    expect(data.current_status).toBe('Delivered')
    expect(data.pickup_date).toBe('2026-01-31T09:10:00+05:30')
    expect(data.delivered_date).toBe('2026-02-01T10:09:00+05:30')
    expect(data.tracking_events[0].status).toBe('Delivered')
    expect(data.tracking_events[1].remarks).toBe('Closed')
    expect(JSON.stringify(data)).not.toContain('sensitive')
  })
  it('rejects mismatches and no-data replies', () => {
    expect(() => normalizeTracking(result, 'XYZ')).toThrow()
    expect(() => normalizeTracking({ statusFlag: false }, 'ABC')).toThrow()
  })
})
